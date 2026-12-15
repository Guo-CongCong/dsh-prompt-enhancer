/**
 * Loader 入口：只允许四件套。
 *
 * 官方包面规范（docs/defensive-patterns/package-surface）明确：函数插件的入口
 * 若在 name/inject/Config/apply 之外再导出实体，或额外提供 default 导出，
 * Loader 会丢弃函数插件命名空间——表现为「包装了、模块也 import 了，但 apply 从不执行」。
 * 同时 `Config` 必须是 Schemastery schema；导出普通对象会被判定校验失败而整条插件被丢弃。
 * 因此这里刻意保持极窄：库的其它导出走 index.js，不经过本文件。
 */
export { name, inject, apply } from './plugin.js';
