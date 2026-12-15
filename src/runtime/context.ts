import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ContextDigest } from '../types.js';

/**
 * 上下文摘要只做两件低风险的事：
 * 1. 看哪些工程文件存在（不读内容）；
 * 2. 读 package.json 的依赖名（只读 key，不读版本、脚本、作者、仓库地址）。
 *
 * 绝不读源码、不读 .env、不遍历目录。所有结果都要用户显式确认后才进提示词。
 */
const STACK_FILES: Array<[string, string]> = [
  ['tsconfig.json', 'TypeScript'],
  ['pnpm-lock.yaml', 'pnpm'],
  ['yarn.lock', 'Yarn'],
  ['Cargo.toml', 'Rust'],
  ['go.mod', 'Go'],
  ['pyproject.toml', 'Python'],
  ['requirements.txt', 'Python'],
  ['pom.xml', 'Maven'],
  ['build.gradle', 'Gradle'],
  ['Dockerfile', 'Docker'],
];

/**
 * 依赖名 -> 标签。只收“会改变提示词写法”的技术选择，
 * 不收 UI 组件库、工具函数这类对约束无影响的包，否则标签会噪声化。
 */
const DEP_TAGS: Record<string, string> = {
  react: 'React',
  next: 'Next.js',
  vue: 'Vue',
  nuxt: 'Nuxt',
  svelte: 'Svelte',
  '@angular/core': 'Angular',
  typescript: 'TypeScript',
  express: 'Express',
  fastify: 'Fastify',
  '@nestjs/core': 'NestJS',
  koa: 'Koa',
  prisma: 'Prisma',
  '@prisma/client': 'Prisma',
  'drizzle-orm': 'Drizzle',
  typeorm: 'TypeORM',
  sequelize: 'Sequelize',
  mongoose: 'Mongoose',
  pg: 'PostgreSQL',
  mysql2: 'MySQL',
  ioredis: 'Redis',
  redis: 'Redis',
  kafkajs: 'Kafka',
  amqplib: 'RabbitMQ',
  vitest: 'Vitest',
  jest: 'Jest',
  '@playwright/test': 'Playwright',
  cypress: 'Cypress',
  electron: 'Electron',
  '@tauri-apps/api': 'Tauri',
  tailwindcss: 'Tailwind CSS',
  graphql: 'GraphQL',
  '@trpc/server': 'tRPC',
  zod: 'Zod',
};

/** 标签优先级：框架先于语言，语言先于工具链，避免 4 个名额被锁文件占满 */
const TAG_PRIORITY = [
  'Next.js',
  'Nuxt',
  'NestJS',
  'React',
  'Vue',
  'Svelte',
  'Angular',
  'Express',
  'Fastify',
  'Koa',
  'Prisma',
  'Drizzle',
  'TypeORM',
  'Sequelize',
  'Mongoose',
  'PostgreSQL',
  'MySQL',
  'Redis',
  'Kafka',
  'RabbitMQ',
  'GraphQL',
  'tRPC',
  'Electron',
  'Tauri',
  'TypeScript',
  'Rust',
  'Go',
  'Python',
  'Maven',
  'Gradle',
  'Vitest',
  'Jest',
  'Playwright',
  'Cypress',
  'Tailwind CSS',
  'Zod',
  'pnpm',
  'Yarn',
  'Docker',
];

export interface DetectContextOptions {
  cwd: string;
  /** 关闭后只按工程文件判断，不读 package.json */
  detectDependencies?: boolean;
  maxTags?: number;
  exists?: (path: string) => boolean;
  readFile?: (path: string) => string | null;
}

function readDependencyNames(readFile: (path: string) => string | null, path: string): string[] {
  const content = readFile(path);
  if (!content) return [];
  try {
    const parsed: unknown = JSON.parse(content);
    if (typeof parsed !== 'object' || parsed === null) return [];
    const pkg = parsed as Record<string, unknown>;
    const names: string[] = [];
    for (const field of ['dependencies', 'devDependencies', 'peerDependencies'] as const) {
      const block = pkg[field];
      if (typeof block !== 'object' || block === null) continue;
      names.push(...Object.keys(block as Record<string, unknown>));
    }
    return names;
  } catch {
    // package.json 损坏不应影响增强，按“没有依赖信息”处理
    return [];
  }
}

/** 只返回标签，不带版本号；保证进入提示词的内容里没有可被当成事实的数字 */
export function detectProjectContext(options: DetectContextOptions): ContextDigest {
  const exists = options.exists ?? ((path: string) => existsSync(path));
  const readFile = options.readFile ?? ((path: string) => {
    try {
      return existsSync(path) ? readFileSync(path, 'utf8') : null;
    } catch {
      return null;
    }
  });
  const maxTags = Math.max(1, options.maxTags ?? 4);

  const tags = new Set<string>();
  for (const [file, tag] of STACK_FILES) {
    if (exists(join(options.cwd, file))) tags.add(tag);
  }

  if (options.detectDependencies !== false) {
    const names = readDependencyNames(readFile, join(options.cwd, 'package.json'));
    if (names.length > 0) tags.add('Node');
    for (const name of names) {
      const tag = DEP_TAGS[name];
      if (tag) tags.add(tag);
    }
  }

  const ordered = TAG_PRIORITY.filter((tag) => tags.has(tag));
  // 优先级表之外的标签按发现顺序补在后面，避免新增依赖时静默丢失
  const extra = [...tags].filter((tag) => !TAG_PRIORITY.includes(tag));

  return {
    workdirKind: exists(join(options.cwd, '.git')) ? 'repo' : 'dir',
    stackTags: [...ordered, ...extra].slice(0, maxTags),
  };
}
