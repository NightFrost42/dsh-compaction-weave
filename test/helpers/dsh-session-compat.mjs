import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

function modulePath(modulesDir, rel) {
  return pathToFileURL(path.join(modulesDir, rel)).href;
}

/**
 * Dual-compatible DSH session test loader supporting both:
 * - DSH 0.2.2-rc.* (`@deepseek-ai/dsh-session` with `Session.create` / `Session.fromRestore` / `SurfaceManager`)
 * - DSH >= 0.2.3-alpha.4 (`@deepseek-ai/dsh-session-store` + `dsh-session-data*` with `Session.fromData`)
 */
export async function loadDshSessionCompat(modulesDir = process.env.DSH_TEST_NODE_MODULES) {
  if (!modulesDir) {
    throw new Error('DSH_TEST_NODE_MODULES is required to load DSH session runtime');
  }

  const storeEntry = path.join(modulesDir, '@deepseek-ai/dsh-session-store/lib/index.js');
  const isSplitStore = fs.existsSync(storeEntry);
  const dshSession = await import(modulePath(modulesDir, '@deepseek-ai/dsh-session/lib/index.js'));

  let Session;
  let SessionStore;
  let SurfaceManager;
  let validateSessionEventData;
  let PersistedSessionDataService = null;
  let ArraySessionData = null;
  let inMemorySessionDataService = null;

  if (isSplitStore) {
    const storeMod = await import(pathToFileURL(storeEntry).href);
    const dataMod = await import(modulePath(modulesDir, '@deepseek-ai/dsh-session-data/lib/index.js'));
    const persistedMod = await import(modulePath(modulesDir, '@deepseek-ai/dsh-session-data-persisted/lib/index.js'));
    Session = storeMod.Session;
    SessionStore = storeMod.SessionStore;
    ArraySessionData = dataMod.ArraySessionData;
    PersistedSessionDataService = persistedMod.PersistedSessionDataService;
    validateSessionEventData = dshSession.validateSessionEventData;

    const canonicalHeader = storeMod.canonicalHeader;
    const readHeaderEntry = (data) => {
      let header = null;
      const endSeq = typeof data?.seq === 'number' ? data.seq : 0;
      const minSeq = typeof data?.inheritedEventCount === 'number' ? data.inheritedEventCount : 0;
      for (let seq = Math.max(0, endSeq - 1); seq >= minSeq; seq -= 1) {
        const event = typeof data.eventAt === 'function' ? data.eventAt(seq) : data.events?.[seq];
        if (event?.type === 'request/header' && event.data?.header) {
          header = typeof canonicalHeader === 'function' ? canonicalHeader(event.data.header) : event.data.header;
          break;
        }
      }
      return { value: header, meta: { registered: true, asOfSeq: endSeq, error: false } };
    };
    const readContextEntry = (data) => {
      let context = null;
      const endSeq = typeof data?.seq === 'number' ? data.seq : 0;
      const minSeq = typeof data?.inheritedEventCount === 'number' ? data.inheritedEventCount : 0;
      for (let seq = Math.max(0, endSeq - 1); seq >= minSeq; seq -= 1) {
        const event = typeof data.eventAt === 'function' ? data.eventAt(seq) : data.events?.[seq];
        if (event?.type === 'request/context' && event.data) {
          context = { ...event.data };
          break;
        }
      }
      return { value: context, meta: { registered: true, asOfSeq: endSeq, error: false } };
    };
    const readToolHistoryEntry = (data) => {
      const headerEntry = readHeaderEntry(data);
      const tools = Array.isArray(headerEntry.value?.tools) ? [...headerEntry.value.tools] : [];
      const ids = tools.map((_, i) => i);
      const declared = Object.create(null);
      const available = [];
      tools.forEach((tool, i) => {
        if (tool?.name) {
          declared[tool.name] = i;
          if (!available.includes(tool.name)) available.push(tool.name);
        }
      });
      return {
        value: {
          pool: tools,
          headers: undefined,
          declared,
          active: ids,
          available,
          baselineSeq: undefined,
          history: { tools: ids, updates: [] },
        },
        meta: { registered: true, asOfSeq: headerEntry.meta.asOfSeq, error: false },
      };
    };
    inMemorySessionDataService = {
      getState(data, key) {
        if (key === 'requestHeader') return readHeaderEntry(data);
        if (key === 'requestContext') return readContextEntry(data);
        if (key === 'toolHistory') return readToolHistoryEntry(data);
        return { value: undefined, meta: { registered: false, asOfSeq: data?.seq ?? 0, error: false } };
      },
      getStates(data, keys) {
        const targetKeys = Array.isArray(keys) ? keys : ['requestHeader', 'requestContext', 'toolHistory'];
        const entries = {};
        for (const key of targetKeys) entries[key] = this.getState(data, key);
        return { asOfSeq: data?.seq ?? 0, entries };
      },
    };

    const probeHeader = dshSession.buildSessionHeader('surface-probe', { cwd: process.cwd(), isSeeded: false });
    const probeLog = dshSession.checkSessionLog('surface-probe', probeHeader, [], 0, 'snapshot');
    const probeSess = Session.fromData(new ArraySessionData(probeLog, inMemorySessionDataService), {
      mode: 'create',
      projections: [],
    });
    SurfaceManager = probeSess.surface.constructor;
  } else {
    Session = dshSession.Session;
    SessionStore = dshSession.SessionStore;
    const surfaceMod = await import(modulePath(modulesDir, '@deepseek-ai/dsh-session/lib/types/surface.js'));
    SurfaceManager = surfaceMod.SurfaceManager;
    validateSessionEventData = surfaceMod.validateSessionEventData;
  }

  function makeHeader(id, { header = undefined, cwd = undefined, isSeeded = false } = {}) {
    if (header) return header;
    if (typeof dshSession.buildSessionHeader === 'function') {
      return dshSession.buildSessionHeader(id, {
        ...(cwd === undefined ? {} : { cwd }),
        isSeeded,
      });
    }
    return {
      id,
      version: dshSession.SESSION_FORMAT_VERSION ?? 4,
      ...(cwd === undefined ? {} : { cwd }),
      createdAt: Date.now(),
      isSeeded,
    };
  }

  async function mountSessionServices(ctx, { persistencePlugin = null, persistenceConfig = null } = {}) {
    new SessionStore(ctx);
    if (PersistedSessionDataService) {
      new PersistedSessionDataService(ctx);
    }
    if (persistencePlugin && persistenceConfig) {
      await persistencePlugin.apply(ctx, persistenceConfig);
    }
  }

  function createDetachedSession({ id, seed = undefined, header = undefined, inheritedEventCount = 0, projections = [] }) {
    if (typeof Session.create === 'function') {
      return Session.create(id, seed, header, inheritedEventCount, projections);
    }
    const resolvedHeader = makeHeader(id, { header });
    const emptyHeader = { ...resolvedHeader, isSeeded: false };
    const emptyLog = dshSession.checkSessionLog(id, emptyHeader, [], 0, 'snapshot');
    const data = new ArraySessionData(emptyLog, inMemorySessionDataService);
    const session = Session.fromData(data, { mode: 'create', projections });
    session.header = resolvedHeader;
    session.inheritedEventCount = inheritedEventCount;
    data.header = resolvedHeader;
    data.inheritedEventCount = inheritedEventCount;
    if (Array.isArray(seed) && seed.length > 0) {
      for (const event of seed) {
        session.commit(event, undefined);
      }
    }
    return session;
  }

  function restoreDetachedSession({ id, events, header, inheritedEventCount = 0, projections = [] }) {
    if (typeof Session.fromRestore === 'function') {
      return Session.fromRestore(id, events, header, inheritedEventCount, 'detached', projections);
    }
    const log = dshSession.checkSessionLog(id, header, events, inheritedEventCount, 'restore');
    const data = new ArraySessionData(log, inMemorySessionDataService);
    return Session.fromData(data, { mode: 'restore', projections });
  }

  async function createPersistedLiveSession(ctx, { id, header = undefined, cwd = undefined, seedEvents = undefined } = {}) {
    const store = ctx.sessions;
    const backend = ctx.sessionPersistence;
    if (typeof Session.create === 'function') {
      const resolvedHeader = header ?? (cwd === undefined ? undefined : makeHeader(id, { cwd }));
      const projections = store.messageProjections ?? [];
      const session = resolvedHeader
        ? Session.create(id, seedEvents, resolvedHeader, 0, projections)
        : Session.create(id, seedEvents, undefined, 0, projections);
      const handle = await backend.create(session.header);
      if (Array.isArray(seedEvents) && seedEvents.length > 0) {
        await handle.append(session.snapshotEvents());
      }
      const detach = store.enter(session);
      store.announce(session);
      return { session, handle, detach, data: null };
    }
    const resolvedHeader = makeHeader(id, { header, cwd });
    const data = await ctx.sessionData.create(resolvedHeader);
    const session = store.prepare(data, { mode: 'create' });
    const handle = data.handle;
    const detach = store.enter(session);
    store.announce(session);
    if (Array.isArray(seedEvents) && seedEvents.length > 0) {
      for (const event of seedEvents) {
        session.commit(event, session.publicationEntry());
      }
    }
    return { session, handle, detach, data };
  }

  function createStoreLiveSession(ctx, { id, header = undefined, cwd = undefined } = {}) {
    const store = ctx.sessions;
    if (typeof store.create === 'function') {
      return store.create(id);
    }
    const resolvedHeader = makeHeader(id, { header, cwd });
    const log = dshSession.checkSessionLog(id, resolvedHeader, [], 0, 'snapshot');
    const data = new ArraySessionData(log, ctx?.sessionData ?? inMemorySessionDataService);
    const session = store.prepare(data, { mode: 'create' });
    store.enter(session);
    store.announce(session);
    return session;
  }

  return {
    isSplitStore,
    dshSession,
    Session,
    SessionStore,
    SurfaceManager,
    validateSessionEventData,
    PersistedSessionDataService,
    ArraySessionData,
    makeHeader,
    mountSessionServices,
    createDetachedSession,
    restoreDetachedSession,
    createPersistedLiveSession,
    createStoreLiveSession,
  };
}
