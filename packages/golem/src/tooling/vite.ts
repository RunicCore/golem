import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { Plugin, ViteDevServer } from 'vite';

import { isGeneratedModelFile } from './generated-paths.js';
import { TYPESCRIPT_FILE, openRewriteProject, type GolemHostOptions, type RewriteProject } from './rewrite-host.js';
import { isInstalledFile } from './path-identity.js';

/**
 * Vite plugin that scans each TypeScript module with the project's own TypeScript, against the golem.yaml named by
 * `config`, `GOLEM_CONFIG` or `./golem.yaml` in Vite's root, and applies the rewrite in memory before Vite strips the
 * types. Put it first in `plugins`: it runs `pre` and must see the file text as it is on disk. A module the scan cannot
 * rewrite fails with its file and line. An id with a query, such as `?raw`, is not the file's own text and passes
 * through, and so do `node_modules`. The first TypeScript module loads the compiler. The dev server watches the files
 * each rewrite depends on, and a build adds them to its watch set. When one changes, or a generated model file of the project does, the project scans again
 * and only the modules whose rewrite came out different, or that failed, are transformed again.
 */
export type { GolemHostOptions };

/** The generated files of one watch run arrive as separate file events; the events inside this window share one reload. */
const RELOAD_WINDOW_MS = 100;

const posix = (file: string): string => file.split(path.sep).join('/');

export function golem(options: GolemHostOptions = {}): Plugin {
  let root = process.cwd();
  let server: ViteDevServer | undefined;
  let opening: Promise<RewriteProject> | undefined;
  let project: RewriteProject | undefined;
  /** The files each module's rewrite depends on, and the modules that depend on each file. */
  const dependenciesOf = new Map<string, readonly string[]>();
  const dependents = new Map<string, Set<string>>();
  /** What each module's last rewrite came to, to tell a dependency change that alters the module from one that does not. */
  const digests = new Map<string, string>();
  /** Cached rewrite result from `rewritesAsBefore` so the immediately following `transform` reuses it without rescanning. */
  const cachedRewrites = new Map<string, { readonly source: string; readonly result: ReturnType<RewriteProject['rewrite']> }>();
  /** Modules whose scan failed: a regenerated model may fix them. */
  const failed = new Set<string>();
  let reloadTimer: NodeJS.Timeout | undefined;

  const open = (): Promise<RewriteProject> => {
    opening ??= openRewriteProject({ cwd: root, ...options }).then((opened) => {
      project = opened;
      return opened;
    }, (error: unknown) => {
      opening = undefined;
      throw error;
    });
    return opening;
  };

  const track = (id: string, dependencies: readonly string[]): void => {
    for (const dependency of dependenciesOf.get(id) ?? []) dependents.get(dependency)?.delete(id);
    dependenciesOf.set(id, dependencies);
    for (const dependency of dependencies) {
      const ids = dependents.get(dependency) ?? new Set<string>();
      ids.add(id);
      dependents.set(dependency, ids);
    }
  };

  const digest = (code: string): string => createHash('sha256').update(code).digest('hex');

  /**
   * Whether `id` still rewrites to what its last transform gave, scanning it again with the project's current state.
   * A module that does not is expected to transform again, so the digest moves to the new rewrite and the result is cached.
   */
  const rewritesAsBefore = (id: string, rewriting: RewriteProject): boolean => {
    try {
      const source = readFileSync(id, 'utf8');
      const again = rewriting.rewrite(id, source);
      const current = again === undefined ? undefined : digest(again.code);
      if (current === digests.get(id)) return true;
      cachedRewrites.set(id, { source, result: again });
      if (current === undefined) digests.delete(id); else digests.set(id, current);
      return false;
    } catch {
      cachedRewrites.delete(id);
      // The next transform fails again with the message.
      return false;
    }
  };

  /** Sends one full reload for the invalidations of the events within the window that this call opens. */
  const reloadSoon = (): void => {
    reloadTimer ??= setTimeout(() => {
      reloadTimer = undefined;
      server?.ws.send({ type: 'full-reload' });
    }, RELOAD_WINDOW_MS);
    reloadTimer.unref();
  };

  /** A project source, rewrite dependency, or generated model file changed: notify the session, then invalidate affected modules. */
  const fileChanged = (changed: string): void => {
    if (!server || !project) return;
    const file = path.resolve(changed);
    const depending = dependents.get(file);
    const generated = isGeneratedModelFile(file)
      || project.generatedWatchFiles.some((watched) => path.resolve(watched) === file);
    const projectTsFile = TYPESCRIPT_FILE.test(file) && !isInstalledFile(file);
    if (!depending && !generated && !projectTsFile && failed.size === 0) return;
    project.changed([file]);
    cachedRewrites.delete(file);
    const ids = new Set([...(depending ?? []), ...(generated || failed.size > 0 ? failed : [])]);
    if (ids.size === 0) return;
    let invalidated = 0;
    for (const id of ids) {
      cachedRewrites.delete(id);
      if (!failed.has(id) && rewritesAsBefore(id, project)) continue;
      failed.delete(id);
      for (const module of server.moduleGraph.getModulesByFile(posix(id)) ?? []) {
        server.moduleGraph.invalidateModule(module);
        invalidated += 1;
      }
    }
    if (invalidated > 0) reloadSoon();
  };

  /** Closes the project, which the next transform opens again. */
  const release = (): void => {
    clearTimeout(reloadTimer);
    reloadTimer = undefined;
    dependenciesOf.clear();
    dependents.clear();
    digests.clear();
    cachedRewrites.clear();
    failed.clear();
    const closing = opening;
    opening = undefined;
    project = undefined;
    void closing?.then((opened) => { opened.close(); }, () => undefined);
  };

  return {
    name: 'golem',
    enforce: 'pre',
    configResolved(config) {
      root = config.root;
    },
    configureServer(devServer) {
      server = devServer;
      for (const event of ['add', 'change', 'unlink'] as const) devServer.watcher.on(event, fileChanged);
    },
    async transform(code, id) {
      if (id.includes('?') || id.startsWith('\0') || !TYPESCRIPT_FILE.test(id) || isInstalledFile(id)) return undefined;
      const rewriting = await open();
      const cached = cachedRewrites.get(id);
      cachedRewrites.delete(id);
      let rewritten: ReturnType<RewriteProject['rewrite']>;
      if (cached !== undefined && cached.source === code) {
        rewritten = cached.result;
      } else {
        try {
          rewritten = rewriting.rewrite(id, code);
        } catch (error) {
          failed.add(id);
          track(id, rewriting.generatedWatchFiles);
          if (server) server.watcher.add([...rewriting.generatedWatchFiles]);
          else for (const dependency of rewriting.generatedWatchFiles) this.addWatchFile(dependency);
          throw error;
        }
      }
      failed.delete(id);
      track(id, rewritten?.dependencies ?? []);
      if (!rewritten) return undefined;
      digests.set(id, digest(rewritten.code));
      // The dev server watches a dependency without importing it: a module that imports the file would be transformed again with every other importer when it changes, whether its rewrite changed or not.
      if (server) server.watcher.add([...rewritten.dependencies]);
      else for (const dependency of rewritten.dependencies) this.addWatchFile(dependency);
      const { map } = rewritten;
      // The map's source is the module's own file name: a served map resolves `sources` against the module's URL.
      return { code: rewritten.code, map: { version: 3, sources: [path.basename(id)], sourcesContent: [code], names: [...map.names], mappings: map.mappings } };
    },
    watchChange(id) {
      // The kept project of a watch build learns of an edit as the dev server's does, in fileChanged.
      if (!server) {
        cachedRewrites.delete(path.resolve(id));
        project?.changed([id]);
      }
    },
    closeBundle() {
      // A watch build keeps the project for its next build and closes it in closeWatcher; the dev server has no closeWatcher and also reports watchMode.
      if (this.meta.watchMode && !server) return;
      release();
    },
    closeWatcher: release,
  };
}
