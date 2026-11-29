// Admission into the host agent's maintenance slot.
//
// `agent.runMaintenance` refuses synchronously while the agent has any other
// activity (a turn, another plugin's maintenance, another compaction entry).
// That refusal happens before the job runs and changes nothing, so it is a
// busy condition, not a compaction failure: callers must not record it as a
// failure or overwrite resumable progress with it.

export const MAINTENANCE_NOT_ADMITTED = 'maintenance-not-admitted';

/**
 * Run `job` inside the agent's maintenance slot. A refusal before the job
 * starts becomes `{ code: 'busy', reason: MAINTENANCE_NOT_ADMITTED }`; errors
 * raised by the job itself pass through unchanged.
 */
export async function runAdmittedMaintenance(agent, job, what = 'compaction') {
  let entered = false;
  try {
    return await agent.runMaintenance((signal) => {
      entered = true;
      return job(signal);
    });
  } catch (error) {
    if (entered) throw error;
    throw Object.assign(
      new Error(`${what} did not start: the agent has other active work; nothing changed`),
      { code: 'busy', reason: MAINTENANCE_NOT_ADMITTED, cause: error },
    );
  }
}
