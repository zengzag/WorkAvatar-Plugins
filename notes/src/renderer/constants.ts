/** Vditor 静态资源路径：开发态由 vite 中间件提供，打包后随插件资源目录加载 */
export const VDITOR_CDN = import.meta.env.DEV ? '/vditor' : './vditor'
