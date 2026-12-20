// 从独立 URL 加载冻结实现的私有纯函数，避免复制预算和身份算法。
// 只为目标 URL 补充导出，不写生产文件，不替换正常导入。
// 钩子在导入完成或失败后立即注销。
import { registerHooks } from 'node:module';

// 按文件与导出集合加载独立模块，返回命名空间，加载错误向外传播。
export async function readPrivateExports(file, names) {
  const key = encodeURIComponent([...names].sort().join(','));
  const target = new URL('../../lib/' + file + '?m0-probe=' + key, import.meta.url);
  const hook = registerHooks({
    load(url, context, nextLoad) {
      const result = nextLoad(url, context);
      if (url !== target.href) return result;
      return { ...result, source: result.source + '\nexport { ' + names.join(', ') + ' };\n' };
    },
  });
  try {
    return await import(target.href);
  } finally {
    hook.deregister();
  }
}
