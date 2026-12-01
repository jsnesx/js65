// SPDX-License-Identifier: MPL-2.0


import * as fs from 'node:fs';
import * as path from 'node:path';

import {assemble, link, searchFiles, type AssemblyInput, type AssemblerOptions, type CancelSignal,
        type FileCallbacks} from '../../../src/libassembler.ts';
import type {AssemblerMessage, SourceInfo} from '../../../src/error.ts';
import {InactiveRegionIndex, MacroIndex, SymbolIndex} from '../../../src/lspindex.ts';
import type {Module, Segment} from '../../../src/module.ts';
import {buildLinkTimeEnv, mergeModuleSegments, replayModules} from '../../../src/assemblypass.ts';
import {dirOf, joinDir} from '../../../src/util.ts';
import type {Diagnostic} from 'vscode-languageserver-protocol';

import {
  type Js65Project,
  type Js65Config,
  findProjectFile,
  loadProject,
  standaloneProject,
  toPosix,
  projectsOwningFile,
} from '../project.ts';
import {messageToDiagnostic, uriToPath, pathToUri} from '../convert.ts';
import {FileCache, type FileDelta, type PreloadedFiles} from '../../../src/worker/filecache.ts';

/** One cached assemble run for a single project. */
export interface ProjectAnalysis {
  readonly project: Js65Project;
  /** Symbol index the LSP navigates against, populated by the assembler. */
  readonly index: SymbolIndex;
  /** Macro/define table the run built for hover. */
  readonly macros: MacroIndex;
  /** Conditional branches this run skipped, for greying them out in the editor. */
  readonly inactiveRegions: InactiveRegionIndex;
  /** Every source/.include/.incbin path the run touched used for invalidation. */
  readonly touchedFiles: ReadonlySet<string>;
  /** Paths the run looked for and did not find. */
  readonly missedFiles: ReadonlySet<string>;
  /** Directories the run listed to expand a glob. */
  readonly listedDirs: ReadonlySet<string>;
  /** True if the project was assembled in standalone (no `js65.json`) mode. */
  readonly standalone: boolean;
  /** Only a skipped `.include` names it, so nothing is published. */
  readonly skipped: boolean;
  /**
   * Modules the assemble produced, retained so `link()` can run on save
   * without reassembling. Empty when the assemble failed outright.
   */
  readonly modules: readonly Module[];
  /** Per-module messages, kept so the late pass can discard a replayed module's. */
  readonly moduleMessages: readonly (readonly AssemblerMessage[])[];
  readonly ramSegments: ReadonlySet<string>;
  /** Pristine base ROM. The linker patches what it is given, so copy. */
  readonly baseRom?: Uint8Array;
  /** What this run reported, republished while the project is not rerun. */
  readonly messages: readonly AssemblerMessage[];
}

export interface AnalysisResult {
  /** URI -> diagnostics for that file. */
  readonly diagnostics: ReadonlyMap<string, Diagnostic[]>;
  /** Per-project results, keyed by project name. */
  readonly projects: ReadonlyMap<string, ProjectAnalysis>;
  /** Source URIs that contributed diagnostics this run, for empty-publish logic. */
  readonly touchedUris: ReadonlySet<string>;
}

/** Options for the analyzer. */
export interface AnalyzerOptions {
  /** Debounce window in ms. Default 200 */
  debounceMs?: number;
  /** Project root fallback when no `js65.json` is found. */
  workspaceRoot: string;
  fsImpl?: typeof fs;
  /** Sink for analyzer log output. */
  onLog?: (msg: string) => void;
  /** Cap on messages a single project's assemble may report. */
  errorLimit?: number;
  /** Replay link-time `.if` bodies on every pass. Default true. */
  latePass?: boolean;
}

interface PendingRun {
  paths: ReadonlySet<string>;
  signal: CancelToken;
}

/** A mutable cancel signal. */
class CancelToken {
  aborted = false;
  get signal(): CancelSignal { return this; }
}

export class Analyzer {
  /** Open documents keyed by their POSIX-normalized path. */
  private readonly openDocs = new Map<string, {version?: number, text: string}>();
  /**
   * Every file the assemble may read. In a worker this is the whole filesystem, kept current
   * by snapshots and deltas the host pushes; in-process it backs an `fsImpl` read-through.
   */
  private readonly cache = new FileCache();
  /** Most recent project, discovered lazily and cached per workspace root. */
  private project: Js65Config | undefined;
  /** Last analysis result, used by feature modules for navigation. */
  private lastResult: AnalysisResult | undefined;
  /** The assembly pass behind lastResult, so relinking does not stack diagnostics. */
  private assembledResult: AnalysisResult | undefined;
  /** The config assembledResult was built against. */
  private analyzedConfig: Js65Config | undefined;
  /** Each project's latest link messages since it was last assembled. */
  private linkMessages = new Map<string, AssemblerMessage[]>();
  /** Pending debounce + cancellation state. */
  private pending: PendingRun | undefined;
  /** CancelToken of the run that has actually started. */
  private inFlight: CancelToken | undefined;
  private debounceTimer: ReturnType<typeof setTimeout> | undefined;

  /** Callbacks waiting for the analyzer to go idle. see `settled()`. */
  private waiters: Array<() => void> = [];

  /** Diagnostics callback which the server wires to `sendNotification`. */
  onDiagnostics?: (result: AnalysisResult) => void;

  constructor(private opts: AnalyzerOptions) {}

  /** Replace the workspace root fallback such as when LSP `initialize` lands. */
  setWorkspaceRoot(root: string): void { this.opts.workspaceRoot = root; }

  /** Replace the whole resident file map, as on project load or reload. */
  setFiles(snapshot: PreloadedFiles): void {
    this.cache.reset(snapshot);
  }

  /** Apply watched-file changes and reanalyze whatever depends on them. */
  applyFileDelta(delta: FileDelta): void {
    const changed = [...delta.deletes];
    for (const [path, content] of delta.upserts) {
      // Saves report files whose contents we may already hold.
      if (!sameContent(this.cache.get(path), content)) changed.push(path);
    }
    this.cache.apply(delta);
    const results = [...this.assembledResult?.projects.values() ?? []];
    const stale = changed.map(toPosix).filter(
        p => !this.openDocs.has(p) && results.some(a => dependsOn(a, p)));
    if (stale.length) this.schedule(stale);
  }

  /** Replace the current project such as when `js65.json` changes. */
  setProject(project: Js65Config | undefined): void {
    this.project = project;
    this.scheduleAll();
  }

  discoverProject(absFile: string): Js65Config | undefined {
    const projectFile = findProjectFile(absFile, this.opts.fsImpl ?? fs);
    if (!projectFile) return undefined;
    try {
      return loadProject(projectFile, this.opts.fsImpl ?? fs);
    } catch (err) {
      this.log(`failed to load ${projectFile}: ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    }
  }

  /** Track an open document. Triggers an analysis pass. */
  open(uri: string, text: string, version?: number): void {
    const p = uriToPath(uri);
    this.openDocs.set(toPosix(p), {version, text});
    this.cache.openBuffer(p, text);
    this.ensureProjectFor(p);
    this.schedule([p]);
  }

  /** Track a document change. Triggers a debounced analysis pass. */
  change(uri: string, text: string, version?: number): void {
    const p = uriToPath(uri);
    this.openDocs.set(toPosix(p), {version, text});
    this.cache.openBuffer(p, text);
    this.schedule([p]);
  }

  /** Forget a closed document. Triggers a re-analysis (other files may have
   *  been reading this one through `.include`). */
  close(uri: string): void {
    const p = uriToPath(uri);
    this.openDocs.delete(toPosix(p));
    this.cache.closeBuffer(p);
    this.schedule([p]);
  }

  getResult(): AnalysisResult | undefined { return this.lastResult; }

  settled(timeoutMs = 10000): Promise<void> {
    if (!this.isBusy()) return Promise.resolve();
    return new Promise<void>(resolve => {
      let done = false;
      const finish = () => { if (!done) { done = true; resolve(); } };
      this.waiters.push(finish);
      const timer = setTimeout(finish, timeoutMs);
      // Don't hold the process open on a timer nobody is waiting for.
      (timer as unknown as {unref?: () => void}).unref?.();
    });
  }

  /** True while a pass is debouncing, queued, or awaiting the assembler. */
  private isBusy(): boolean {
    return this.debounceTimer !== undefined || this.pending !== undefined ||
        this.inFlight !== undefined;
  }

  /** Release `settled()` waiters, but only once the analyzer is truly idle. */
  private notifySettled(): void {
    if (this.isBusy()) return;
    const waiting = this.waiters;
    this.waiters = [];
    for (const w of waiting) w();
  }

  getProject(name: string): ProjectAnalysis | undefined {
    return this.lastResult?.projects.get(name);
  }

  peekDoc(uri: string): string | undefined {
    const p = uriToPath(uri);
    return this.openDocs.get(toPosix(p))?.text;
  }

  /** All known projects from the current config, in declaration order. */
  get projects(): readonly Js65Project[] {
    return this.project?.projects ?? [];
  }

  private makeCallbacks(touched: Set<string>): FileCallbacks & {
    readText: (base: string, rel: string) => string,
  } {
    // Only *successful* reads are recorded. The include path search involves
    // lots of unsuccessful reads trying to find the right path so skip those,
    // which searchFiles handles by only returning the base that hit.
    const cached = this.cache.callbacks(touched);
    const fsImpl = this.opts.fsImpl;
    if (!fsImpl) return cached;

    const bytes = new Map<string, Uint8Array>();
    const texts = new Map<string, string>();
    // A test `fsImpl` may hand back a string where node hands back a Buffer, so normalize to
    // bytes here and let each caller decode as it needs.
    const readThrough = (posix: string): Uint8Array | undefined => {
      const memo = bytes.get(posix);
      if (memo) return memo;
      try {
        const raw = fsImpl.readFileSync(pathFromPosix(posix)) as unknown as Uint8Array | string;
        const found = typeof raw === 'string'
            ? new TextEncoder().encode(raw)
            : new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
        bytes.set(posix, found);
        return found;
      } catch {
        return undefined;
      }
    };
    const readText = (base: string, rel: string): string => {
      const posix = joinDir(toPosix(base), toPosix(rel));
      if (this.cache.has(posix)) return cached.readText(base, rel);
      let text = texts.get(posix);
      if (text === undefined) {
        const found = readThrough(posix);
        if (found === undefined) throw new Error(`ENOENT ${posix}`);
        text = new TextDecoder().decode(found);
        texts.set(posix, text);
      }
      touched.add(posix);
      return text;
    };
    // Disk plus unsaved buffers, which only the cache knows about.
    const listDir = (dir: string): string[] => {
      const out = new Set<string>();
      let failure: unknown;
      try {
        for (const e of fsImpl.readdirSync(pathFromPosix(dir), {withFileTypes: true})) {
          out.add(e.isDirectory() ? `${e.name}/` : e.name);
        }
      } catch (err) {
        failure = err;
      }
      try {
        for (const entry of this.cache.listDir(dir)) out.add(entry);
      } catch {
        if (failure) throw failure;
      }
      return [...out];
    };
    return {
      readText,
      listDir,
      resolveText: searchFiles(readText),
      resolveBinary: searchFiles((base, rel) => {
        const posix = joinDir(toPosix(base), toPosix(rel));
        if (this.cache.has(posix)) return cached.resolveBinary([base], rel)?.content;
        const found = readThrough(posix);
        if (found === undefined) throw new Error(`ENOENT ${posix}`);
        touched.add(posix);
        return found;
      }),
    };
  }

  /** Record the lookups that came up empty, so creating those files counts. */
  private trackLookups(cb: FileCallbacks, missed: Set<string>,
                       listed: Set<string>): FileCallbacks {
    const note = (bases: readonly string[], name: string, hit = bases.length) => {
      for (const base of bases.slice(0, hit)) {
        missed.add(joinDir(toPosix(base), toPosix(name)));
      }
    };
    return {
      resolveText: (bases, name) => {
        const found = cb.resolveText(bases, name);
        note(bases, name, found?.baseIndex);
        return found;
      },
      resolveBinary: (bases, name) => {
        const found = cb.resolveBinary(bases, name);
        note(bases, name, found?.baseIndex);
        return found;
      },
      listDir: cb.listDir && (dir => {
        listed.add(toPosix(dir));
        return cb.listDir!(dir);
      }),
    };
  }

  /** Ensure a project is loaded for the given file, lazy-loading if needed. */
  private ensureProjectFor(absFile: string): void {
    if (this.project !== undefined) return; // explicit set or already-missing
    const found = this.discoverProject(absFile);
    if (found) this.project = found;
  }

  /** Schedule an analysis pass for the files owning the changed paths. */
  private schedule(changedPaths: string[]): void {
    // A close with no docs left still has to run: the pass is what produces the
    // empty publish that clears the closed file's squiggles.
    if (!this.openDocs.size && !this.lastResult) return;
    if (this.pending) this.pending.signal.aborted = true;
    if (this.inFlight) this.inFlight.aborted = true;
    // Union rather than replace: editing file A then file B inside one debounce
    // window must rebuild both projects, not just B's.
    const paths = new Set<string>([
      ...(this.pending?.paths ?? []),
      ...changedPaths.map(toPosix),
    ]);
    const token = new CancelToken();
    this.pending = {paths, signal: token};
    const debounceMs = this.opts.debounceMs ?? 200;
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = undefined;
      const p = this.pending!;
      this.pending = undefined;
      this.inFlight = p.signal;
      // Never leave `run()` unguarded: an escaped rejection here is an
      // unhandled rejection, which under Node's default takes the process down.
      void this.run(p.paths, p.signal).catch(err => {
        // Clear the token this pass owned, or `settled()` waiters would block
        // until their timeout on a run that is already over.
        if (this.inFlight === p.signal) this.inFlight = undefined;
        this.reportInternalError(err);
        this.notifySettled();
      });
    }, debounceMs);
  }

  /** Report an error that escaped an analysis pass. Never throws. */
  private reportInternalError(err: unknown): void {
    this.log(`internal error: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
  }

  /** Route a log line to the injected sink, defaulting to stderr. */
  private log(msg: string): void {
    const sink = this.opts.onLog;
    if (sink) {
      sink(`js65-lsp: ${msg}`);
    } else {
      // stderr only. stdout belongs to the JSON-RPC stream.
      console.error(`js65-lsp: ${msg}`);
    }
  }

  /** Schedule a full rebuild (e.g. after a project-file change). */
  private scheduleAll(): void {
    if (!this.openDocs.size && !this.lastResult) return;
    this.schedule([...this.openDocs.keys()]);
  }

  private async run(changedPaths: ReadonlySet<string>, token: CancelToken): Promise<void> {
    if (token.aborted) return;
    const config = this.project;
    const previous: ReadonlyMap<string, ProjectAnalysis> =
        this.assembledResult?.projects ?? new Map();
    const results = new Map<string, ProjectAnalysis>();
    const rerun = new Set<string>();

    // Results from before a config reload describe projects that are gone.
    for (const [name, analysis] of previous) {
      if (!analysis.standalone && config?.projects.includes(analysis.project)) {
        results.set(name, analysis);
      }
    }

    for (const project of this.pickProjectsToRun(config, changedPaths, results, previous)) {
      if (token.aborted) return;
      results.set(project.name, await this.analyzeProject(project, false, token));
      rerun.add(project.name);
    }

    // Open files no project reads still get *some* analysis, as standalone programs.
    for (const p of this.openDocs.keys()) {
      if (token.aborted) return;
      if (isCoveredBy(results, p)) continue;
      const prior = previous.get(p);
      const skipped = this.namedBySkippedInclude(results, p);
      if (prior?.standalone && prior.skipped === skipped && config === this.analyzedConfig &&
          !touchesAny(prior, changedPaths)) {
        results.set(p, prior);
        continue;
      }
      const project = standaloneProject(p, this.opts.workspaceRoot);
      project.allowJavascript = inheritsJavascript(config, p);
      const analysis = await this.analyzeProject(project, true, token);
      results.set(project.name, skipped ? {...analysis, skipped, messages: []} : analysis);
      rerun.add(project.name);
    }

    // A newer pass superseded this one while it was awaiting the assembler.
    if (token.aborted) return;

    for (const name of this.linkMessages.keys()) {
      if (rerun.has(name) || !results.has(name)) this.linkMessages.delete(name);
    }
    this.analyzedConfig = config;
    this.assembledResult = buildResult(results);
    const result = this.withLinkMessages(this.assembledResult);
    this.lastResult = result;
    if (this.inFlight === token) this.inFlight = undefined;
    this.onDiagnostics?.(result);
    this.notifySettled();
  }

  /** Whether `file` belongs to a conditional branch some run did not take. */
  private namedBySkippedInclude(
      results: ReadonlyMap<string, ProjectAnalysis>, file: string): boolean {
    const {readText} = this.makeCallbacks(new Set());
    for (const {project, inactiveRegions, touchedFiles} of results.values()) {
      for (const includer of touchedFiles) {
        const regions = inactiveRegions.forFile(includer);
        if (!regions.length) continue;
        let lines: string[];
        try {
          lines = readText('', includer).split('\n');
        } catch {
          continue;
        }
        const bases = [dirOf(includer), ...project.includePaths];
        for (const {startLine, endLine} of regions) {
          for (const line of lines.slice(startLine - 1, endLine)) {
            const name = INCLUDE_LINE.exec(line)?.[1];
            if (name && bases.some(b => joinDir(b, toPosix(name)) === file)) return true;
          }
        }
      }
    }
    return false;
  }

  /** Assemble one project. */
  private async analyzeProject(
      project: Js65Project,
      standalone: boolean,
      token: CancelToken): Promise<ProjectAnalysis> {
    const touched = new Set<string>();
    // Seed with the entry sources so the include graph has roots even if
    // the assembler bails before reading anything.
    for (const s of project.sources) touched.add(toPosix(s));

    const index = new SymbolIndex();
    const macros = new MacroIndex();
    const inactiveRegions = new InactiveRegionIndex();
    const asmOpts: AssemblerOptions = {
      includePaths: project.includePaths,
      binIncludePaths: project.binIncludePaths,
      lineContinuations: true,
      generateDebugInfo: true,
      collectReferences: true,
      symbolIndex: index,
      macroIndex: macros,
      inactiveRegionIndex: inactiveRegions,
      // Without these every `.ifdef` guarded block is invisible to the LSP, so
      // whole banks go undeclared and the symbols inside them never resolve.
      defines: project.defines,
      features: project.features,
      allowJavascript: project.allowJavascript,
      errorLimit: this.opts.errorLimit ?? DEFAULT_LSP_ERROR_LIMIT,
      // Workspace-wide, so a standalone file in a project folder lints the same
      // way the projects around it do.
      lint: this.project?.lint,
    };
    const files = this.makeCallbacks(touched);
    const missedFiles = new Set<string>();
    const listedDirs = new Set<string>();
    const callbacks = this.trackLookups(files, missedFiles, listedDirs);

    // Any file in the project may be missing (a typo'd path in js65.json, or a
    // source deleted while the editor is open). Reading them inside the try
    // turns that into a diagnostic on a real document rather than a rejection
    // that escapes the pass.
    let messages: AssemblerMessage[];
    let modules: readonly Module[] = [];
    let moduleMessages: readonly (readonly AssemblerMessage[])[] = [];
    let baseRom: Uint8Array | undefined;
    const romMessages: AssemblerMessage[] = [];
    if (project.baseRom) {
      const found = callbacks.resolveBinary([''], project.baseRom)?.content;
      baseRom = typeof found === 'string' ? new TextEncoder().encode(found) : found;
      if (!baseRom) {
        romMessages.push(
            {level: 'warning', message: `Could not find baseRom: ${project.baseRom}`});
      }
    }
    try {
      const inputs: AssemblyInput[] = [];
      for (const s of project.sources) {
        const posix = toPosix(s);
        inputs.push({
          type: 'source',
          // Hand the assembler a POSIX path so the index/diagnostics line up
          // with what `touched` and `openDocs` already keyed on.
          name: posix,
          code: files.readText('', posix),
        });
      }
      const result = assemble(inputs, {...asmOpts, baseRom}, callbacks, undefined,
                              token.signal);
      // A module that blew up outright has messages but no group of its own.
      const grouped = new Set(result.moduleMessages.flat());
      const hidden = new Set([...result.moduleMessages,
                              result.messages.filter(m => !grouped.has(m))]
          .flatMap(followOnErrors));
      messages = result.messages.filter(m => !hidden.has(m));
      modules = result.modules;
      moduleMessages = result.moduleMessages.map(g => g.filter(m => !hidden.has(m)));
    } catch (err) {
      messages = [internalErrorMessage(err, project)];
    }

    // Before the standalone downgrade, since replay's import branch resolves
    // names the regex would otherwise downgrade.
    if (this.opts.latePass !== false && modules.length) {
      // Replaying a module with a failed block would bring the cascade back.
      const replayable = modules.map((m, i) =>
          moduleMessages[i]?.some(isJsFailure) ? {...m, lateAssembly: undefined} : m);
      const late = this.runLatePass(project, replayable, moduleMessages,
                                    {index, macros, inactiveRegions}, token.signal);
      if (late) {
        messages = late.messages;
        modules = late.modules;
      }
    }

    if (standalone) {
      // A file with no owning project gets noise from undefined symbols that
      // a real link would have resolved. Downgrade per the plan.
      messages = [...downgradeUndefinedForStandalone(messages),
                  ...standaloneAutoImportWarnings(modules)];
    }

    // Anchored since `bucketMessages` drops anything without a location.
    return {project, index, macros, inactiveRegions, touchedFiles: touched, standalone,
            skipped: false, missedFiles, listedDirs, modules, moduleMessages,
            messages: [...romMessages, ...messages].map(m => anchorToProject(m, project)),
            baseRom, ramSegments: collectRamSegments(project, modules)};
  }

  private runLatePass(
      project: Js65Project,
      modules: readonly Module[],
      moduleMessages: readonly (readonly AssemblerMessage[])[],
      indexes: {index: SymbolIndex, macros: MacroIndex, inactiveRegions: InactiveRegionIndex},
      signal: CancelSignal,
  ): {messages: AssemblerMessage[], modules: readonly Module[]} | undefined {
    if (!modules.some(m => m.lateAssembly)) return undefined;
    try {
      const segments = mergeModuleSegments(modules, project);
      const linkEnv = buildLinkTimeEnv(modules, segments);
      const replayIndex = new SymbolIndex();
      const replayMacros = new MacroIndex();
      const replayRegions = new InactiveRegionIndex();
      const replayed = replayModules([...modules], moduleMessages, linkEnv, signal, {
        symbolIndex: replayIndex,
        macroIndex: replayMacros,
        inactiveRegionIndex: replayRegions,
        errorLimit: this.opts.errorLimit ?? DEFAULT_LSP_ERROR_LIMIT,
      });
      if (replayed.replayed.length) {
        indexes.index.dropFiles(replayIndex.rootScopeFiles());
        indexes.index.adopt(replayIndex);
        indexes.macros.adopt(replayMacros);
        indexes.inactiveRegions.adopt(replayRegions);
      }
      return {messages: replayed.messages, modules: replayed.modules};
    } catch (err) {
      // `Expected a constant` is a legitimate link-domain error that the save
      // pass reports properly, so keep pass 1's list rather than surfacing an
      // internal error on every keystroke.
      this.log(`late pass failed for ${project.name}: ${
          err instanceof Error ? err.message : String(err)}`);
      return undefined;
    }
  }

  /**
   * Re-link the projects owning a saved file and merge the linker's diagnostics
   * (segment overflow, free-space problems) into the published set. Assembling
   * already happened so this reuses the modules that pass produced.
   *
   * Skipped for projects with no memory layout to place chunks into
   */
  async linkSaved(uri: string): Promise<AnalysisResult | undefined> {
    const result = this.assembledResult;
    if (!result) return undefined;
    const file = toPosix(uriToPath(uri));
    let linked = false;

    for (const analysis of result.projects.values()) {
      if (!analysis.touchedFiles.has(file)) continue;
      if (analysis.skipped || !analysis.modules.length) continue;
      if (analysis.messages.some(isJsFailure)) continue;
      if (!hasMemoryLayout(analysis)) continue;
      let messages: AssemblerMessage[];
      try {
        const out = link([...analysis.modules], {
          target: analysis.project.target,
          linkerConfig: analysis.project.linkerConfig,
          linkerConfigName: analysis.project.linkerConfigPath,
          allowJavascript: analysis.project.allowJavascript,
          baseRom: analysis.baseRom?.slice(),
        });
        messages = out.messages;
      } catch (err) {
        messages = [internalErrorMessage(err, analysis.project)];
      }
      // anchorToProject is used here in case the error message doesn't have a source location
      // which can happen right now with things like ld65 linker cfg files.
      this.linkMessages.set(analysis.project.name,
                            messages.map(m => anchorToProject(m, analysis.project)));
      linked = true;
    }
    if (!linked) return undefined;

    const merged = this.withLinkMessages(result);
    this.lastResult = merged;
    this.onDiagnostics?.(merged);
    return merged;
  }

  /** The assembly diagnostics with the outstanding link ones layered over. */
  private withLinkMessages(result: AnalysisResult): AnalysisResult {
    const diagnostics = new Map<string, Diagnostic[]>(
        [...result.diagnostics].map(([k, v]) => [k, [...v]]));
    const touchedUris = new Set(result.touchedUris);
    for (const messages of this.linkMessages.values()) {
      bucketMessages(messages, diagnostics, touchedUris, p => pathToUri(p));
    }
    return {diagnostics, projects: result.projects, touchedUris};
  }

  /**
   * Decide which configured projects need to reassemble: those that own or
   * last read a changed path, and any whose result a config reload dropped.
   * A path no project owns also runs every project without a result.
   */
  private pickProjectsToRun(
      config: Js65Config | undefined, changed: ReadonlySet<string>,
      current: ReadonlyMap<string, ProjectAnalysis>,
      previous: ReadonlyMap<string, ProjectAnalysis>): Js65Project[] {
    if (!config) return [];
    const out = new Set<Js65Project>();
    for (const p of changed) {
      const owners = projectsOwningFile(config, p);
      for (const u of owners) out.add(u);
      for (const u of config.projects) {
        const analysis = current.get(u.name);
        if (analysis ? dependsOn(analysis, p) : !owners.length) out.add(u);
      }
    }
    for (const u of config.projects) {
      if (previous.get(u.name)?.standalone === false && !current.has(u.name)) out.add(u);
    }
    return config.projects.filter(u => out.has(u));
  }
}

/**
 * Per-project message cap. Far above the CLI's 30 so a real file's diagnostics are
 * never truncated, but bounded so that a pathological buffer can't build an
 * unbounded message list on every keystroke.
 */
const DEFAULT_LSP_ERROR_LIMIT = 1000;

const INCLUDE_LINE = /^\s*\.include\s+"([^"]+)"/i;

/** The messages `jspreprocessor.ts` fails with. */
const JS_FAILURE = new RegExp(
    '^(JavaScript block failed|This frontend has no JavaScript engine|' +
    'Could not (find|read) \\.js|Unknown \\.jsmodule|\\.jsinput |\\.js\\w+ requires )');

function isJsFailure(msg: AssemblerMessage): boolean {
  return msg.level === 'error' && JS_FAILURE.test(msg.message);
}

/** The errors reported after a module's first JavaScript failure. */
function followOnErrors(messages: readonly AssemblerMessage[]): AssemblerMessage[] {
  const first = messages.findIndex(isJsFailure);
  if (first < 0) return [];
  return messages.slice(first + 1).filter(m => m.level === 'error' && !isJsFailure(m));
}

/** Collects every project's messages into one publishable result. */
function buildResult(projects: ReadonlyMap<string, ProjectAnalysis>): AnalysisResult {
  const diagnostics = new Map<string, Diagnostic[]>();
  const touchedUris = new Set<string>();
  for (const analysis of projects.values()) {
    bucketMessages(analysis.messages, diagnostics, touchedUris, p => pathToUri(p));
  }
  return {diagnostics, projects, touchedUris};
}

function touchesAny(analysis: ProjectAnalysis, paths: ReadonlySet<string>): boolean {
  return [...paths].some(p => dependsOn(analysis, p));
}

/** Only files beside a `js65.json` that already runs JavaScript may. */
function inheritsJavascript(config: Js65Config | undefined, file: string): boolean {
  return !!config && file.startsWith(`${config.rootDir}/`) &&
      config.projects.some(p => p.allowJavascript);
}

/** Whether a change to `path` could alter this run's outcome. */
function dependsOn(analysis: ProjectAnalysis, path: string): boolean {
  if (analysis.touchedFiles.has(path) || analysis.missedFiles.has(path)) return true;
  // A `**` glob can match below any directory it listed.
  for (let dir = dirOf(path); dir; dir = dirOf(dir)) {
    if (analysis.listedDirs.has(dir)) return true;
  }
  return false;
}

function sameContent(a: string | Uint8Array | undefined,
                     b: string | Uint8Array): boolean {
  if (a === undefined) return false;
  if (typeof a === 'string' || typeof b === 'string') return a === b;
  return a.length === b.length && a.every((byte, i) => byte === b[i]);
}

/** True if any completed project analysis actually read this file. */
function isCoveredBy(projects: ReadonlyMap<string, ProjectAnalysis>, file: string): boolean {
  for (const analysis of projects.values()) {
    if (analysis.touchedFiles.has(file)) return true;
  }
  return false;
}

/**
 * Build the fallback diagnostic for an error that escaped the assemble. It gets
 * a `source` pointing at the project's first entry file: a message with no source
 * is dropped by the bucketing loop, which would clear every existing squiggle
 * and report nothing at all.
 */
function internalErrorMessage(err: unknown, project: Js65Project): AssemblerMessage {
  const file = project.sources[0] ? toPosix(project.sources[0]) : undefined;
  const source: SourceInfo | undefined =
      file ? {file, line: 1, column: 0} : undefined;
  const msg: AssemblerMessage = {
    level: 'error',
    message: `js65-lsp internal error: ${err instanceof Error ? err.message : String(err)}`,
  };
  if (source) msg.source = source;
  return msg;
}

/**
 * Give a message with no location one pointing at the project's entry file, so it
 * reaches a document the user can actually see. Messages that already have a
 * source are returned untouched.
 */
function anchorToProject(msg: AssemblerMessage, project: Js65Project): AssemblerMessage {
  if (msg.source) return msg;
  const file = project.sources[0] ? toPosix(project.sources[0]) : undefined;
  if (!file) return msg;
  return {...msg, source: {file, line: 1, column: 0}};
}

/**
 * Bucket messages by URI, deduping on (file, line, column, message). A header
 * included by two sources in the same project otherwise reports every diagnostic
 * in it twice.
 */
function bucketMessages(
    messages: readonly AssemblerMessage[],
    diagnostics: Map<string, Diagnostic[]>,
    touchedUris: Set<string>,
    uriOf: (p: string) => string): void {
  const seen = new Set<string>();
  for (const msg of messages) {
    const file = msg.source?.file;
    if (!file) continue; // unlocated errors stay unattributed
    const key = `${file}\0${msg.source!.line}\0${msg.source!.column}\0${msg.message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const uri = uriOf(file);
    touchedUris.add(uri);
    const diags = diagnostics.get(uri) ?? [];
    diagnostics.set(uri, diags);
    diags.push(messageToDiagnostic(msg, uriOf));
  }
}

/**
 * Whether a project has enough of a memory layout for `link()` to place its
 * chunks. Three ways to get one:
 *
 *  - an ld65 linker config, or
 *  - a built-in `target` layout, or
 *  - js65's extended `.segment` syntax, which declares the layout in the source
 *    itself (`.segment "CODE" :size $4000 :mem $8000 :out "%O"`, or an
 *    anonymous `.segment $8000 :size $4000`). Those land in the assembled
 *    module's `segments`.
 *
 * Without one of those, linking is not just pointless but actively harmful: a
 * ca65-style source that says `.segment "CODE"` and expects the layout to
 * arrive from a config we weren't told about links to `Could not find space for
 * chunk Code in CODE`, which is an artifact of our own missing configuration,
 * not a bug in the user's code.
 *
 * A bare `.segment "NAME"` contributes nothing to `segments`, so the only thing
 * to rule out is ca65's predeclared `ZEROPAGE`, which `.zeropage` registers as
 * `{name, addressing: 1}` with no placement of any kind.
 */
function hasMemoryLayout(analysis: ProjectAnalysis): boolean {
  if (analysis.project.linkerConfig || analysis.project.target) return true;
  return analysis.modules.some(m => m.segments?.some(
      s => s.size !== undefined || s.memory !== undefined ||
           s.offset !== undefined || s.out !== undefined ||
           s.free?.length));
}

function collectRamSegments(
    project: Js65Project, modules: readonly Module[]): ReadonlySet<string> {
  const byName = mergeModuleSegments(modules, project);
  const out = new Set<string>();
  for (const [name, seg] of byName) {
    if (isRamSegment(seg, byName)) out.add(name);
  }
  return out;
}

function isRamSegment(segment: Segment, byName: ReadonlyMap<string, Segment>,
                      seen = new Set<string>()): boolean {
  if (segment.bss != null) return segment.bss;
  if (segment.load != null && !seen.has(segment.name)) {
    seen.add(segment.name);
    const target = byName.get(segment.load);
    if (target) return isRamSegment(target, byName, seen);
  }
  return !segment.out && segment.offset == null;
}

/**
 * Standalone mode never links, so an `.autoimport`ed name that no other file
 * would have exported produces no diagnostic at all. Surface each one as the
 * same `[standalone]` warning a declared-but-unresolved import gets.
 */
function standaloneAutoImportWarnings(
    modules: readonly Module[]): AssemblerMessage[] {
  const out: AssemblerMessage[] = [];
  for (const m of modules) {
    for (const {name, source} of m.autoImports ?? []) {
      out.push({level: 'warning', source,
                message: `[standalone] Symbol '${name}' undefined`});
    }
  }
  return out;
}

/**
 * In standalone mode (no `js65.json`), the file isn't being linked and any
 * import/export references will be unresolved. Downgrade those
 * to warnings so they don't drown out the real diagnostics.
 */
function downgradeUndefinedForStandalone(messages: AssemblerMessage[]): AssemblerMessage[] {
  // With autoimport on, an undeclared name becomes an implicit import, so the
  // complaint arrives from the linker as "never exported" rather than from the
  // assembler as "undefined". Both mean the same thing here.
  const UNDEFINED = /undefined|never exported/i;
  return messages.map(m => m.level === 'error' && UNDEFINED.test(m.message)
      ? {...m, level: 'warning', message: `[standalone] ${m.message}`} : m);
}

/** Convert a POSIX-normalized path back into an OS path (for disk reads). */
function pathFromPosix(posix: string): string {
  return path.normalize(posix.split('/').join(path.sep));
}
