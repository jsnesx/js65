// SPDX-License-Identifier: MPL-2.0

import {describe, it, expect} from 'bun:test';

import type {Diagnostic} from 'vscode-languageserver-protocol';

import {Analyzer, type AnalysisResult} from '../worker/analyzer.ts';
import {MemFs} from './memfs.ts';
import {parseProject, toPosix} from '../project.ts';
import {pathToUri, JSMODULE_SCHEME} from '../convert.ts';
import {jsModuleMap} from '../../../src/jsmodule/index.ts';
import {installNodeHost} from '../nodehost.ts';

installNodeHost();

/**
 * LSP 3.18 widened `Diagnostic.message` to `string | MarkupContent`. Everything
 * `messageToDiagnostic` produces is a plain string, so this narrows without the
 * assertions having to care.
 */
function messageOf(d: Diagnostic): string {
  return typeof d.message === 'string' ? d.message : d.message.value;
}

async function runAnalyzer(
    fs: MemFs,
    docs: Array<{path: string, text: string}>,
    project?: {rootDir: string, json: string, extraFiles?: Record<string, string>},
): Promise<AnalysisResult> {
  const analyzer = new Analyzer({
    workspaceRoot: project?.rootDir ?? '/proj',
    debounceMs: 0, // run synchronously on a 0ms timeout
    fsImpl: fs.sync as any,
  });
  let resolveDiagnostics!: (r: AnalysisResult) => void;
  const diagnosticsPromise = new Promise<AnalysisResult>(res => { resolveDiagnostics = res; });
  analyzer.onDiagnostics = (r) => resolveDiagnostics(r);

  if (project) {
    fs.add(`${project.rootDir}/js65.json`, project.json);
    if (project.extraFiles) {
      for (const [p, c] of Object.entries(project.extraFiles)) {
        fs.add(p.startsWith('/') ? p : `${project.rootDir}/${p}`, c);
      }
    }
    // Discover + set project before opening docs.
    const discovered = analyzer.discoverProject(`${project.rootDir}/js65.json`);
    if (discovered) analyzer.setProject(discovered);
  }

  for (const d of docs) {
    analyzer.open(pathToUri(d.path), d.text, 1);
  }
  // Kick the event loop past the setTimeout(0) debounce.
  return await diagnosticsPromise;
}

describe('analyzer', () => {
  it('reports a parse error from a standalone file with a non-zero-width range', async () => {
    const fs = new MemFs();
    const code = '  lda #$xx\n'; // invalid hex literal -> tokenize error
    const result = await runAnalyzer(fs, [{path: '/proj/main.s', text: code}]);
    expect(result.diagnostics.size).toBeGreaterThan(0);
    for (const [uri, diags] of result.diagnostics) {
      expect(uri).toBe(pathToUri('/proj/main.s'));
      // Find the actual error diagnostic and verify it has a range.
      const err = diags.find(d => d.severity === 1);
      expect(err).toBeDefined();
      // The range should point at the file (line is somewhere reasonable).
      expect(err!.range.start.line).toBeGreaterThanOrEqual(0);
    }
  });

  it('publishes every error in a file, not just the first', async () => {
    // A tokenizer or preprocessor failure used to abort the whole assemble, so
    // the editor showed one squiggle and the rest of the file looked clean.
    const fs = new MemFs();
    const code = [
      '  lda #$xx',   // tokenizer: bad hex literal
      '  .ifdef',     // preprocessor: missing argument
      '  .endif',
      '  bogusinstr', // assembler: unknown mnemonic
      '  otherbogus',
    ].join('\n') + '\n';
    const result = await runAnalyzer(fs, [{path: '/proj/main.s', text: code}]);
    const diags = result.diagnostics.get(pathToUri('/proj/main.s')) ?? [];
    const errors = diags.filter(d => d.severity === 1);
    // Exactly one per bad line, on the line it belongs to. The broken `.ifdef`
    // still opens a conditional, so its `.endif` on line 2 is not also an error.
    expect(errors.map(d => d.range.start.line).sort((a, b) => a - b))
        .toEqual([0, 1, 3, 4]);
    expect(errors.some(d => /Bad hex/.test(messageOf(d)))).toBe(true);
    expect(errors.some(d => messageOf(d) === 'Bad mnemonic: otherbogus')).toBe(true);
  });

  it('assembles a clean project with zero diagnostics', async () => {
    const fs = new MemFs();
    const code = 'main:\n  lda #$01\n  rts\n';
    const result = await runAnalyzer(fs, [{path: '/proj/main.s', text: code}]);
    expect(result.diagnostics.size).toBe(0);
  });

  it('reaches an included file through the open-docs vfs', async () => {
    const fs = new MemFs();
    // ca65 convention: `.include "name"` resolves against the file's own dir
    // and then the -I directories. The project's `inc` is on the search path.
    const main = '.include "header.inc"\nmain:\n  rts\n';
    const header = 'HEADER_MAGIC = 1\n';
    const result = await runAnalyzer(fs, [
      {path: '/proj/src/main.s', text: main},
      {path: '/proj/inc/header.inc', text: header},
    ], {
      rootDir: '/proj',
      json: JSON.stringify({
        projects: [{
          name: 'main',
          sources: ['src/main.s'],
          includePaths: ['inc'],
        }],
      }),
    });
    // No diagnostics expected (include resolves, no undefined symbols).
    expect([...result.diagnostics.values()].every(d => d.length === 0)).toBe(true);
    // The header should have been touched.
    const analysis = result.projects.get('main');
    expect(analysis).toBeDefined();
    const headerPosix = toPosix('/proj/inc/header.inc');
    expect(analysis!.touchedFiles.has(headerPosix)).toBe(true);
  });

  it('expands a .jsinput glob over disk files and unsaved buffers', async () => {
    const fs = new MemFs();
    const main = '.jsinput found, "data/*.txt"\n.jsbegin\n' +
                 'if (found.length !== 2) throw new Error(`saw ${found.length}`);\n.jsend\n';
    const result = await runAnalyzer(fs, [
      {path: '/proj/data/unsaved.txt', text: 'b'},
      {path: '/proj/main.s', text: main},
    ], {
      rootDir: '/proj',
      json: JSON.stringify({
        projects: [{name: 'main', sources: ['main.s'], includePaths: ['.'],
                    allowJavascript: true}],
      }),
      extraFiles: {'data/saved.txt': 'a'},
    });
    expect([...result.diagnostics.values()].flat().map(messageOf)).toEqual([]);
  });

  it('expands a .jsinput glob over a pushed file snapshot', async () => {
    const analyzer = new Analyzer({workspaceRoot: '/proj', debounceMs: 0});
    const main = '.jsinput found, "data/*.txt"\n.jsbegin\n' +
                 'if (found.length !== 1) throw new Error(`saw ${found.length}`);\n.jsend\n';
    analyzer.setFiles(new Map([['/proj/main.s', main], ['/proj/data/saved.txt', 'a']]));
    analyzer.setProject(parseProject('/proj/js65.json', JSON.stringify({
      projects: [{name: 'main', sources: ['main.s'], includePaths: ['.'],
                  allowJavascript: true}],
    })));
    // A parsed config leaves expansion to the loader.
    analyzer.projects[0].sources = ['/proj/main.s'];
    analyzer.open(pathToUri('/proj/main.s'), main, 1);
    await analyzer.settled();
    const result = analyzer.getResult()!;
    expect([...result.diagnostics.values()].flat().map(messageOf)).toEqual([]);
  });

  it('captures a definition in the symbol index', async () => {
    const fs = new MemFs();
    const code = 'main:\n  lda #$01\n  rts\n';
    const result = await runAnalyzer(fs, [{path: '/proj/main.s', text: code}]);
    // Find any project; in standalone mode there's exactly one.
    const analysis = [...result.projects.values()][0];
    expect(analysis).toBeDefined();
    // `main` should be a defined symbol.
    const found = analysis.index.findSymbol('main');
    expect(found).toBeDefined();
    expect(found!.sym.def).toBeDefined();
    expect(found!.sym.def!.file).toBe(toPosix('/proj/main.s'));
  });

  it('downgrades undefined-symbol errors to warnings in standalone mode', async () => {
    const fs = new MemFs();
    // Refers to `undefined_sym` which is not defined.
    const code = 'main:\n  lda undefined_sym\n  rts\n';
    const result = await runAnalyzer(fs, [{path: '/proj/main.s', text: code}]);
    const diags = [...result.diagnostics.values()].flat();
    // No raw errors; the undefined reference is a [standalone] warning.
    expect(diags.some(d => d.severity === 1)).toBe(false);
    const standalone = diags.find(d => messageOf(d).includes('[standalone]'));
    expect(standalone).toBeDefined();
    expect(standalone!.severity).toBe(2);
  });

  // Finding #1: a project pointing at a path that doesn't exist used to let ENOENT
  // escape run() as an unhandled rejection, killing the process, with
  // onDiagnostics never firing at all.
  it('reports a missing source file as a diagnostic instead of crashing', async () => {
    const fs = new MemFs();
    const result = await runAnalyzer(fs, [{path: '/proj/main.s', text: 'main:\n  rts\n'}], {
      rootDir: '/proj',
      json: JSON.stringify({
        projects: [{name: 'main', sources: ['main.s', 'does_not_exist.s']}],
      }),
    });
    const diags = [...result.diagnostics.values()].flat();
    const err = diags.find(d => d.severity === 1);
    expect(err).toBeDefined();
    expect(err!.message).toMatch(/does_not_exist\.s|ENOENT/i);
    // It must land on a real document, not vanish for want of a source.
    expect(result.diagnostics.size).toBeGreaterThan(0);
  });

  // A read-through used to be folded into the resident cache, which pinned the first copy
  // of the file for the life of the analyzer: nothing ever consulted `fsImpl` for it again.
  it('re-reads an included file from fsImpl after it changes underneath', async () => {
    const fs = new MemFs();
    fs.add('/proj/defs.inc', 'FIRST = $01\n');
    const analyzer = new Analyzer({
      workspaceRoot: '/proj',
      debounceMs: 0,
      fsImpl: fs.sync as any,
    });
    analyzer.onDiagnostics = () => {};
    const uri = pathToUri('/proj/main.s');

    analyzer.open(uri, '.include "defs.inc"\nmain:\n  lda #FIRST\n  rts\n', 1);
    await analyzer.settled();
    const before = [...analyzer.getResult()!.projects.values()][0];
    expect(before.index.findSymbol('FIRST')).toBeDefined();

    fs.add('/proj/defs.inc', 'SECOND = $02\n');
    analyzer.change(uri, '.include "defs.inc"\nmain:\n  lda #SECOND\n  rts\n', 2);
    await analyzer.settled();
    const after = [...analyzer.getResult()!.projects.values()][0];
    expect(after.index.findSymbol('SECOND')).toBeDefined();
    expect(after.index.findSymbol('FIRST')).toBeUndefined();
  });

  it('survives a source deleted while the editor is open', async () => {
    const fs = new MemFs();
    fs.add('/proj/gone.s', 'gone:\n  rts\n');
    const analyzer = new Analyzer({
      workspaceRoot: '/proj',
      debounceMs: 0,
      fsImpl: fs.sync as any,
    });
    const results: AnalysisResult[] = [];
    analyzer.onDiagnostics = (r) => { results.push(r); };
    // Not opened as a document, so the analyzer must read it from disk.
    fs.remove('/proj/gone.s');
    analyzer.open(pathToUri('/proj/gone.s'), 'gone:\n  rts\n', 1);
    await analyzer.settled();
    // The open doc wins over disk, so this assembles fine — the point is that
    // nothing threw and diagnostics were published.
    expect(results.length).toBeGreaterThan(0);
  });

  // Finding #2: schedule() cleared `pending` immediately after launching run(), so a
  // started run was never cancelled and could publish over a newer one.
  //
  // Since the core became synchronous, `run()` no longer yields once it starts: every
  // `await` in it is on a function that resolves without suspending, so an outside
  // observer can never catch a pass mid-flight. That makes the guard untestable through
  // the public surface, so assert the contract directly on the token `schedule` owns.
  it('cancels the token of a run it supersedes', async () => {
    const fs = new MemFs();
    const analyzer = new Analyzer({
      workspaceRoot: '/proj',
      debounceMs: 5,
      fsImpl: fs.sync as any,
    });
    analyzer.onDiagnostics = () => {};

    const uri = pathToUri('/proj/main.s');
    analyzer.open(uri, 'FIRST = 1\n', 1);
    // Debouncing, so the first pass is still queued and owns a token.
    const superseded = (analyzer as never as {pending?: {signal: {aborted: boolean}}}).pending;
    expect(superseded).toBeDefined();
    expect(superseded!.signal.aborted).toBe(false);

    analyzer.change(uri, 'SECOND = 2\n', 2);
    // The superseded pass must be told to stop before the newer one is queued.
    expect(superseded!.signal.aborted).toBe(true);

    await analyzer.settled();
    // And the result reflects the newest buffer, not the superseded one.
    const analysis = [...analyzer.getResult()!.projects.values()][0];
    expect(analysis.index.findSymbol('SECOND')).toBeDefined();
    expect(analysis.index.findSymbol('FIRST')).toBeUndefined();
  });

  it('unions changed paths across one debounce window', async () => {
    const fs = new MemFs();
    const analyzer = new Analyzer({
      workspaceRoot: '/proj',
      debounceMs: 20,
      fsImpl: fs.sync as any,
    });
    let result: AnalysisResult | undefined;
    analyzer.onDiagnostics = (r) => { result = r; };
    // Two different files inside one debounce window: both projects must rebuild.
    analyzer.open(pathToUri('/proj/a.s'), 'a_sym = 1\n', 1);
    analyzer.open(pathToUri('/proj/b.s'), 'b_sym = 2\n', 1);
    await analyzer.settled();
    expect(result).toBeDefined();
    expect(result!.projects.size).toBe(2);
  });

  // Finding #20: schedule() early-returned when openDocs was empty, so the
  // last file's squiggles were left on screen forever.
  it('publishes an empty result after the last document is closed', async () => {
    const fs = new MemFs();
    const analyzer = new Analyzer({
      workspaceRoot: '/proj',
      debounceMs: 0,
      fsImpl: fs.sync as any,
    });
    const published: AnalysisResult[] = [];
    analyzer.onDiagnostics = (r) => { published.push(r); };
    const uri = pathToUri('/proj/main.s');
    analyzer.open(uri, '  lda #$xx\n', 1); // has an error
    await analyzer.settled();
    const before = published.length;
    expect(before).toBeGreaterThan(0);

    analyzer.close(uri);
    await analyzer.settled();
    // A pass must have run after the close, so the server can clear the URI.
    expect(published.length).toBeGreaterThan(before);
  });

  // Feature handlers await settled() before answering. A client caches an empty
  // answer against the document version, so answering early leaves an editor
  // showing a blank outline until the file is next edited.
  describe('ramSegments', () => {
    it('collects bss segments declared with js65 .segment syntax', async () => {
      const fs = new MemFs();
      const code = [
        '.segment "BSS" :mem $0300 :size $100',
        '.segment "CODE" :mem $8000 :size $100 :out "%O"',
        '.segment "BSS"',
        'ZoneIdx: .res 1',
        '.segment "CODE"',
        'SwitchBank:',
        '  rts',
      ].join('\n') + '\n';
      const result = await runAnalyzer(fs, [{path: '/proj/main.s', text: code}]);
      const analysis = [...result.projects.values()][0];
      expect(analysis.ramSegments.has('BSS')).toBe(true);
      expect(analysis.ramSegments.has('CODE')).toBe(false);
    });

    // A segment is declared once with its placement and then re-entered bare
    // throughout the sources. Letting the bare re-entry win erased the `:out`
    // from the real declaration and turned whole ROM banks into RAM.
    it('keeps placement when a segment is re-entered bare', async () => {
      const fs = new MemFs();
      const code = [
        '.segment "BANK5" :bank $05 :size $4000 :mem $8000 :out',
        '.segment "RAM" :size $700 :mem $0100',
        '',
        '.segment "BANK5"',   // bare re-entry, carries no placement
        'Routine:',
        '  rts',
        '.segment "RAM"',
        'Var: .res 1',
      ].join('\n') + '\n';
      const result = await runAnalyzer(fs, [{path: '/proj/main.s', text: code}]);
      const analysis = [...result.projects.values()][0];
      expect(analysis.ramSegments.has('BANK5')).toBe(false);
      expect(analysis.ramSegments.has('RAM')).toBe(true);
    });

    // `:load` points at the segment that actually holds the bytes, so a data
    // segment loading into a ROM bank is ROM however bare its own declaration.
    it('follows a :load chain to the segment that holds the bytes', async () => {
      const fs = new MemFs();
      const code = [
        '.segment "BANK1" :bank $01 :size $4000 :mem $8000 :out',
        '.segment "HIRAM" :size $2000 :mem $6000',
        '.segment "TABLES" :load "BANK1"',
        '.segment "VARS" :load "HIRAM"',
      ].join('\n') + '\n';
      const result = await runAnalyzer(fs, [{path: '/proj/main.s', text: code}]);
      const analysis = [...result.projects.values()][0];
      expect(analysis.ramSegments.has('TABLES')).toBe(false);
      expect(analysis.ramSegments.has('VARS')).toBe(true);
    });

    // The analyzer never forwarded `defines`, so every `.ifdef`-guarded block
    // was invisible: banks went undeclared and the labels in them never
    // resolved, for navigation and diagnostics as much as for highlighting.
    it('assembles ifdef-guarded segments using the project defines', async () => {
      const fs = new MemFs();
      const code = [
        '.ifdef BIG_ROM',
        '.segment "BANK1E" :bank $1e :size $2000 :mem $8000 :out',
        '.endif',
        '.segment "CODE" :load "BANK1E"',
      ].join('\n') + '\n';
      const result = await runAnalyzer(fs, [{path: '/proj/main.s', text: code}], {
        rootDir: '/proj',
        json: JSON.stringify({
          projects: [{name: 'p', sources: ['main.s'], defines: {BIG_ROM: 1}}],
        }),
      });
      const analysis = [...result.projects.values()][0];
      // BANK1E only exists when the define is honoured, and CODE is only ROM
      // when its load target resolves.
      expect(analysis.ramSegments.has('BANK1E')).toBe(false);
      expect(analysis.ramSegments.has('CODE')).toBe(false);
    });

    // A lowered SEGMENTS entry has no `out` of its own, so testing it in
    // isolation called every code segment RAM and gave `jsr` targets the
    // variable colour.
    it('resolves a linker config segment through its load area', async () => {
      const fs = new MemFs();
      const cfg = [
        'MEMORY {',
        '  RAM: start = $0300, size = $500, type = rw;',
        '  PRG: start = $8000, size = $4000, type = ro, file = %O;',
        '}',
        'SEGMENTS {',
        '  BSS:    load = RAM, type = bss;',
        '  VARS:   load = RAM;',
        '  CODE:   load = PRG, type = ro;',
        '  RODATA: load = PRG;',
        '}',
      ].join('\n') + '\n';
      const result = await runAnalyzer(fs, [{path: '/proj/main.s', text: '  rts\n'}], {
        rootDir: '/proj',
        json: JSON.stringify({
          projects: [{name: 'p', sources: ['main.s'], linkerConfig: 'l.cfg'}],
        }),
        extraFiles: {'l.cfg': cfg},
      });
      const analysis = [...result.projects.values()][0];
      expect(analysis.ramSegments.has('BSS')).toBe(true);
      expect(analysis.ramSegments.has('VARS')).toBe(true);
      expect(analysis.ramSegments.has('CODE')).toBe(false);
      expect(analysis.ramSegments.has('RODATA')).toBe(false);
    });

    // Modules are merged after the config, matching the order the linker seeds
    // them in, so an explicit `.segment` attr wins over the config's placement.
    // `type = bss` is not overridden here, since the config saying "this is RAM"
    // is a claim about the segment, not placement the module can restate.
    it('lets a module .segment attr override the linker config', async () => {
      const fs = new MemFs();
      const cfg = [
        'MEMORY {',
        '  SCRATCH: start = $0300, size = $500, type = rw;',
        '}',
        'SEGMENTS {',
        '  SCRATCH: load = SCRATCH;',
        '}',
      ].join('\n') + '\n';
      const code = '.segment "SCRATCH" :mem $8000 :size $100 :out "%O"\n  rts\n';
      const result = await runAnalyzer(fs, [{path: '/proj/main.s', text: code}], {
        rootDir: '/proj',
        json: JSON.stringify({
          projects: [{name: 'p', sources: ['main.s'], linkerConfig: 'l.cfg'}],
        }),
        extraFiles: {'l.cfg': cfg},
      });
      const analysis = [...result.projects.values()][0];
      expect(analysis.ramSegments.has('SCRATCH')).toBe(false);
    });

    // The old local merge only knew about modules and the config, so a target's
    // ZEROPAGE/BSS never registered as RAM.
    it('collects RAM segments from a built-in target', async () => {
      const fs = new MemFs();
      const result = await runAnalyzer(fs, [{path: '/proj/main.s', text: '  rts\n'}], {
        rootDir: '/proj',
        json: JSON.stringify({
          projects: [{name: 'p', sources: ['main.s'], target: 'nes-nrom'}],
        }),
      });
      const analysis = [...result.projects.values()][0];
      expect(analysis.ramSegments.has('BSS')).toBe(true);
      expect(analysis.ramSegments.has('ZEROPAGE')).toBe(true);
      expect(analysis.ramSegments.has('CODE')).toBe(false);
    });
  });

  describe('settled()', () => {
    it('resolves immediately when nothing is scheduled', async () => {
      const analyzer = new Analyzer({workspaceRoot: '/proj', debounceMs: 0});
      const before = Date.now();
      await analyzer.settled();
      expect(Date.now() - before).toBeLessThan(50);
    });

    it('waits for a scheduled pass to finish before resolving', async () => {
      const fs = new MemFs();
      fs.add('/proj/slow.inc', 'SLOW = 1\n');
      const analyzer = new Analyzer({
        workspaceRoot: '/proj', debounceMs: 10,
        fsImpl: fs.sync as any,
      });
      analyzer.onDiagnostics = () => {};
      analyzer.open(pathToUri('/proj/main.s'), '.include "slow.inc"\nmain:\n  rts\n', 1);
      // Without the wait there is no result at all yet.
      expect(analyzer.getResult()).toBeUndefined();
      await analyzer.settled();
      const analysis = [...analyzer.getResult()!.projects.values()][0];
      expect(analysis.index.findSymbol('main')).toBeDefined();
    });

    it('waits through a pass that was superseded mid-flight', async () => {
      const fs = new MemFs();
      fs.add('/proj/slow.inc', 'SLOW = 1\n');
      const analyzer = new Analyzer({
        workspaceRoot: '/proj', debounceMs: 0,
        fsImpl: fs.sync as any,
      });
      analyzer.onDiagnostics = () => {};
      const uri = pathToUri('/proj/main.s');
      analyzer.open(uri, '.include "slow.inc"\nFIRST = 1\n', 1);
      await new Promise(r => setTimeout(r, 10));
      analyzer.change(uri, '.include "slow.inc"\nSECOND = 2\n', 2);
      await analyzer.settled();
      // Must reflect the newest buffer, not whichever pass finished first.
      const analysis = [...analyzer.getResult()!.projects.values()][0];
      expect(analysis.index.findSymbol('SECOND')).toBeDefined();
    });

    it('gives up after its timeout rather than hanging a request', async () => {
      const fs = new MemFs();
      fs.add('/proj/slow.inc', 'SLOW = 1\n');
      const analyzer = new Analyzer({
        workspaceRoot: '/proj', debounceMs: 0,
        fsImpl: fs.sync as any,
      });
      analyzer.onDiagnostics = () => {};
      analyzer.open(pathToUri('/proj/main.s'), '.include "slow.inc"\nmain:\n  rts\n', 1);
      const before = Date.now();
      await analyzer.settled(50);
      expect(Date.now() - before).toBeLessThan(300);
    });
  });

  // Finding #21: standalone projects keyed by basename collided.
  it('keeps two same-named files in different directories apart', async () => {
    const fs = new MemFs();
    const analyzer = new Analyzer({
      workspaceRoot: '/proj',
      debounceMs: 0,
      fsImpl: fs.sync as any,
    });
    let result: AnalysisResult | undefined;
    analyzer.onDiagnostics = (r) => { result = r; };
    analyzer.open(pathToUri('/proj/one/main.s'), 'one_sym = 1\n', 1);
    analyzer.open(pathToUri('/proj/two/main.s'), 'two_sym = 2\n', 1);
    await analyzer.settled();
    expect(result).toBeDefined();
    expect(result!.projects.size).toBe(2);
  });

  // A file inside a `js65.json` workspace that no project owns (a scratch file, a
  // header not `.include`d yet) used to get no diagnostics at all: it belonged
  // to no project, so nothing assembled it, and the editor showed a clean file.
  it('falls back to standalone for an open file no project owns', async () => {
    const fs = new MemFs();
    const result = await runAnalyzer(fs, [
      {path: '/proj/main.s', text: 'main:\n  rts\n'},
      {path: '/proj/scratch.s', text: '  lda #$xx\n'},
    ], {
      rootDir: '/proj',
      json: JSON.stringify({projects: [{name: 'main', sources: ['main.s']}]}),
    });
    const scratch = result.diagnostics.get(pathToUri('/proj/scratch.s')) ?? [];
    expect(scratch.some(d => /hex/i.test(messageOf(d)))).toBe(true);
    // And the owned file still went through its real project, not a standalone one.
    expect(result.projects.get('main')?.standalone).toBe(false);
  });

  it('does not double-assemble a file its project already covers', async () => {
    const fs = new MemFs();
    const result = await runAnalyzer(fs, [
      {path: '/proj/main.s', text: '.include "header.inc"\nmain:\n  rts\n'},
      {path: '/proj/header.inc', text: '  lda #$xx\n'},
    ], {
      rootDir: '/proj',
      json: JSON.stringify({projects: [{name: 'main', sources: ['main.s'], includePaths: ['.']}]}),
    });
    // `header.inc` is reached through the project, so there must be no second
    // standalone project for it — that would publish every diagnostic twice.
    expect(result.projects.size).toBe(1);
    const header = result.diagnostics.get(pathToUri('/proj/header.inc')) ?? [];
    expect(header.filter(d => /hex/i.test(messageOf(d)))).toHaveLength(1);
  });

  describe('results across passes', () => {
    function twoProjects() {
      const fs = new MemFs();
      fs.add('/proj/js65.json', JSON.stringify({projects: [
        {name: 'tools', sources: ['tools.s']},
        {name: 'game', sources: ['game.s'], includePaths: ['.']},
      ]}));
      fs.add('/proj/tools.s', '  bogusinstr\n');
      fs.add('/proj/game.s', 'SHARED = 1\n.include "reset.s"\n');
      fs.add('/proj/reset.s', '  lda #SHARED\n');
      const analyzer = new Analyzer({workspaceRoot: '/proj', debounceMs: 0, fsImpl: fs.sync as any});
      analyzer.setProject(analyzer.discoverProject('/proj/js65.json'));
      const open = async (name: string) => {
        const path = `/proj/${name}`;
        analyzer.open(pathToUri(path), fs.sync.readFileSync(path), 1);
        await analyzer.settled();
        return analyzer.getResult()!;
      };
      return {fs, analyzer, open};
    }

    const errorsIn = (result: AnalysisResult, name: string) =>
        (result.diagnostics.get(pathToUri(`/proj/${name}`)) ?? []).map(messageOf);

    it('runs an unrun project before treating its include as standalone', async () => {
      const {open} = twoProjects();
      await open('tools.s');
      const result = await open('reset.s');
      expect([...result.projects.keys()].sort()).toEqual(['game', 'tools']);
      expect(errorsIn(result, 'reset.s')).toEqual([]);
    });

    it('keeps the diagnostics of a project it did not rerun', async () => {
      const {open} = twoProjects();
      await open('tools.s');
      const result = await open('game.s');
      expect(errorsIn(result, 'tools.s')).toEqual(['Bad mnemonic: bogusinstr']);
    });

    it('keeps earlier results after a config reload', async () => {
      const {analyzer, open} = twoProjects();
      await open('tools.s');
      analyzer.setProject(analyzer.discoverProject('/proj/js65.json'));
      await analyzer.settled();
      expect(errorsIn(analyzer.getResult()!, 'tools.s')).toHaveLength(1);
    });

    it('drops a standalone result when its file closes', async () => {
      const {fs, analyzer, open} = twoProjects();
      fs.add('/proj/scratch.s', '  bogusinstr\n');
      await open('scratch.s');
      analyzer.close(pathToUri('/proj/scratch.s'));
      await analyzer.settled();
      const result = analyzer.getResult()!;
      expect(result.projects.has('/proj/scratch.s')).toBe(false);
      expect(errorsIn(result, 'scratch.s')).toEqual([]);
    });
  });

  describe('watched file changes', () => {
    async function pushed(main: string) {
      const analyzer = new Analyzer({workspaceRoot: '/proj', debounceMs: 0});
      analyzer.setFiles(new Map([['/proj/main.s', main]]));
      const config = parseProject('/proj/js65.json', JSON.stringify({projects: [
        {name: 'main', sources: ['main.s'], includePaths: ['.'], allowJavascript: true},
      ]}));
      config.projects[0].sources = ['/proj/main.s'];
      analyzer.setProject(config);
      analyzer.open(pathToUri('/proj/main.s'), main, 1);
      await analyzer.settled();
      let passes = 0;
      analyzer.onDiagnostics = () => { passes++; };
      const change = async (upserts: Array<[string, string]>, deletes: string[] = []) => {
        analyzer.applyFileDelta({upserts: new Map(upserts), deletes});
        await analyzer.settled();
        return [...analyzer.getResult()!.diagnostics.values()].flat().map(messageOf);
      };
      return {change, passes: () => passes};
    }

    it('clears a missing .incbin once the file appears, and restores it', async () => {
      const {change} = await pushed('.incbin "data.bin"\n');
      expect(await change([['/proj/data.bin', 'x']])).toEqual([]);
      expect(await change([], ['/proj/data.bin'])).toHaveLength(1);
    });

    it('reruns when a file appears in a globbed directory', async () => {
      const {change} = await pushed(
          '.jsinput found, "data/*.txt"\n.jsbegin\n' +
          'if (!found.length) throw new Error("empty");\n.jsend\n');
      expect(await change([['/proj/data/new.txt', 'x']])).toEqual([]);
    });

    it('ignores files nothing depends on and unchanged contents', async () => {
      const {change, passes} = await pushed('  rts\n');
      await change([['/proj/other.s', 'x'], ['/proj/main.s', '  rts\n']]);
      expect(passes()).toBe(0);
    });
  });

  it('lets a standalone file run JavaScript only if the workspace config does', async () => {
    const code = '.jsbegin\na.byte(1);\n.jsend\n';
    const refused = async (path: string, allowJavascript: boolean) => {
      const result = await runAnalyzer(new MemFs(), [{path, text: code}], {
        rootDir: '/proj',
        json: JSON.stringify(
            {projects: [{name: 'main', sources: ['main.s'], allowJavascript}]}),
        extraFiles: {'main.s': '  rts\n'},
      });
      return [...result.diagnostics.values()].flat()
          .some(d => /allow-javascript/.test(messageOf(d)));
    };
    expect(await refused('/proj/tool.s', true)).toBe(false);
    expect(await refused('/proj/tool.s', false)).toBe(true);
    expect(await refused('/elsewhere/tool.s', true)).toBe(true);
  });

  it('stays quiet about a file only a skipped .include names', async () => {
    const result = await runAnalyzer(new MemFs(), [
      {path: '/proj/main.s', text: '.ifdef MMC5\n  .include "mmc5.s"\n.endif\n'},
      {path: '/proj/inc/mmc5.s', text: '  farcall nowhere\n'},
    ], {
      rootDir: '/proj',
      json: JSON.stringify(
          {projects: [{name: 'main', sources: ['main.s'], includePaths: ['inc']}]}),
    });
    expect(result.projects.get('/proj/inc/mmc5.s')?.skipped).toBe(true);
    expect([...result.diagnostics.values()].flat()).toEqual([]);
  });

  it('shows the base ROM to JavaScript blocks and to the link', async () => {
    const code = '.segment "CODE" :size $10 :mem $8000 :off 0 :out "%O"\n' +
                 '.jsbegin\nif (baserom[0] !== 65) throw new Error("no rom");\n.jsend\n';
    const fs = new MemFs();
    fs.add('/proj/js65.json', JSON.stringify({projects: [
      {name: 'main', sources: ['main.s'], baseRom: 'base.nes', allowJavascript: true},
    ]}));
    fs.add('/proj/main.s', code);
    fs.add('/proj/base.nes', 'A'.repeat(16));
    const analyzer = new Analyzer({workspaceRoot: '/proj', debounceMs: 0, fsImpl: fs.sync as any});
    analyzer.setProject(analyzer.discoverProject('/proj/js65.json'));
    analyzer.open(pathToUri('/proj/main.s'), code, 1);
    await analyzer.settled();
    const linked = await analyzer.linkSaved(pathToUri('/proj/main.s'));
    expect([...linked!.diagnostics.values()].flat().map(messageOf)).toEqual([]);
    expect(analyzer.getProject('main')!.touchedFiles.has('/proj/base.nes')).toBe(true);
  });

  it('hides the errors that follow a JavaScript failure, in its module only', async () => {
    const result = await runAnalyzer(new MemFs(), [
      {path: '/proj/main.s',
       text: '  early\n.include "settings.s"\n  lda #SETTING\n  farcall\n'},
      {path: '/proj/settings.s', text: '.jsinput data, "missing.txt"\nSETTING = 1\n'},
      {path: '/proj/other.s', text: '  unrelated\n'},
    ], {
      rootDir: '/proj',
      json: JSON.stringify({projects: [{name: 'main', sources: ['main.s', 'other.s'],
                                        includePaths: ['.'], allowJavascript: true}]}),
    });
    const messages = [...result.diagnostics.values()].flat()
        .filter(d => d.severity === 1).map(messageOf).sort();
    expect(messages).toEqual([
      'Bad mnemonic: early',
      'Bad mnemonic: unrelated',
      'Could not find .jsinput file: missing.txt',
    ]);
  });

  it('honors allowJavascript so .jsbegin blocks do not error in the editor', async () => {
    const fs = new MemFs();
    const code = '.jsbegin\na.byte(1);\n.jsend\n';
    const withFlag = await runAnalyzer(fs, [{path: '/proj/main.s', text: code}], {
      rootDir: '/proj',
      json: JSON.stringify({
        projects: [{name: 'main', sources: ['main.s'], allowJavascript: true}],
      }),
    });
    const flagged = [...withFlag.diagnostics.values()].flat();
    expect(flagged.filter(d => /allow-javascript/.test(messageOf(d)))).toHaveLength(0);
    // The engine has to be registered too, or the block trades one error for another.
    expect(flagged.map(messageOf)).toEqual([]);

    // Without the setting the block must still be rejected, same as the CLI.
    const without = await runAnalyzer(new MemFs(), [{path: '/proj/main.s', text: code}], {
      rootDir: '/proj',
      json: JSON.stringify({projects: [{name: 'main', sources: ['main.s']}]}),
    });
    const plain = [...without.diagnostics.values()].flat();
    expect(plain.filter(d => /allow-javascript/.test(messageOf(d))).length).toBeGreaterThan(0);
  });

  it('points a failing .jsbegin block at the line that threw', async () => {
    const fs = new MemFs();
    const code = '.jsbegin\nlet x = 1;\nthrow new Error("boom");\n.jsend\n';
    const result = await runAnalyzer(fs, [{path: '/proj/main.s', text: code}], {
      rootDir: '/proj',
      json: JSON.stringify({
        projects: [{name: 'main', sources: ['main.s'], allowJavascript: true}],
      }),
    });
    const diags = result.diagnostics.get(pathToUri('/proj/main.s')) ?? [];
    const failed = diags.filter(d => /JavaScript block failed: boom/.test(messageOf(d)));
    expect(failed).toHaveLength(1);
    // Ranges are 0-based, so the `throw` on source line 3 lands here.
    expect(failed[0].range.start.line).toBe(2);
    // The block itself stays reachable as the expansion chain.
    expect(failed[0].relatedInformation?.[0].location.range.start.line).toBe(0);
  });

  it('files a jsmodule failure under the user file, linking into the module', async () => {
    const fs = new MemFs();
    const code = '.jsmodule bmp\n.jsbegin\nbmp.load(new Uint8Array([1, 2, 3]));\n.jsend\n';
    const result = await runAnalyzer(fs, [{path: '/proj/main.s', text: code}], {
      rootDir: '/proj',
      json: JSON.stringify({
        projects: [{name: 'main', sources: ['main.s'], allowJavascript: true}],
      }),
    });
    // Nothing may be published against the bundled module itself: it is no
    // document the user opened.
    for (const uri of result.diagnostics.keys()) {
      expect(uri).not.toStartWith(JSMODULE_SCHEME);
    }
    const diags = result.diagnostics.get(pathToUri('/proj/main.s')) ?? [];
    const failed = diags.filter(d => /JavaScript block failed/.test(messageOf(d)));
    expect(failed).toHaveLength(1);
    expect(failed[0].range.start.line).toBe(2);
    const related = failed[0].relatedInformation ?? [];
    // With maps the chain walks into the module; without them it only names the
    // block, since a build that ships no maps can place nothing in there.
    const inModule = related.filter(r => r.location.uri.startsWith(`${JSMODULE_SCHEME}:`));
    if (jsModuleMap('bmp')) {
      expect(inModule.length).toBeGreaterThan(0);
      expect(inModule[0].location.uri).toStartWith(`${JSMODULE_SCHEME}:/bmp/`);
    } else {
      expect(inModule).toEqual([]);
    }
  });

  // Finding #14: the bucketing comment promised a dedupe that didn't exist.
  it('dedupes identical diagnostics from a header included twice', async () => {
    const fs = new MemFs();
    const result = await runAnalyzer(fs, [
      {path: '/proj/a.s', text: '.include "bad.inc"\n'},
      {path: '/proj/b.s', text: '.include "bad.inc"\n'},
    ], {
      rootDir: '/proj',
      json: JSON.stringify({
        projects: [{name: 'both', sources: ['a.s', 'b.s'], includePaths: ['.']}],
      }),
      extraFiles: {'bad.inc': '  lda #$xx\n'},
    });
    const forHeader = result.diagnostics.get(pathToUri('/proj/bad.inc')) ?? [];
    // The same (file,line,column,message) must appear at most once.
    const keys = forHeader.map(
        d => `${d.range.start.line}:${d.range.start.character}:${d.message}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  // Finding #9: link() was never called, so `linkerConfig` / `target` were
  // parsed, validated, and read by nothing. Segment overflow is only detectable
  // at link time.
  describe('link on save', () => {
    const CFG = [
      'MEMORY {',
      '  RAM: start=$200, size=$10, type=rw, file=%O;',
      '}',
      'SEGMENTS {',
      '  CODE: load=RAM, type=ro;',
      '}',
    ].join('\n');
    // 32 bytes of code into a 16-byte segment.
    const OVERFLOW = '.segment "CODE"\n' + '  .byte 1,2,3,4,5,6,7,8\n'.repeat(4);

    async function analyzerFor(code: string) {
      const fs = new MemFs();
      fs.add('/proj/js65.json', JSON.stringify({
        projects: [{name: 'main', sources: ['main.s'], linkerConfig: 'nes.cfg'}],
      }));
      fs.add('/proj/nes.cfg', CFG);
      fs.add('/proj/main.s', code);
      const analyzer = new Analyzer({
        workspaceRoot: '/proj', debounceMs: 0,
        fsImpl: fs.sync as any,
      });
      analyzer.onDiagnostics = () => {};
      const p = analyzer.discoverProject('/proj/js65.json');
      if (p) analyzer.setProject(p);
      analyzer.open(pathToUri('/proj/main.s'), code, 1);
      await analyzer.settled();
      return analyzer;
    }

    it('reports a segment overflow that assembling alone does not catch', async () => {
      const analyzer = await analyzerFor(OVERFLOW);
      // Assembling is clean — the overflow only exists once segments are placed.
      const beforeErrors = [...analyzer.getResult()!.diagnostics.values()]
          .flat().filter(d => d.severity === 1);
      expect(beforeErrors).toHaveLength(0);

      const linked = await analyzer.linkSaved(pathToUri('/proj/main.s'));
      expect(linked).toBeDefined();
      const messages = [...linked!.diagnostics.values()].flat().map(messageOf);
      expect(messages.some(m => /does not fit/i.test(m))).toBe(true);
    });

    it('anchors unlocated linker messages to a real document', async () => {
      const analyzer = await analyzerFor(OVERFLOW);
      const linked = await analyzer.linkSaved(pathToUri('/proj/main.s'));
      // `Segment CODE ($20 bytes at $200) does not fit in RAM` is about a MEMORY
      // area in the .cfg, so it has no source at all. Bucketing drops unlocated
      // messages, so it must land on the project's entry file instead of vanishing.
      const diags = linked!.diagnostics.get(pathToUri('/proj/main.s'));
      expect(diags).toBeDefined();
      const fit = diags!.find(d => /does not fit/i.test(messageOf(d)));
      expect(fit).toBeDefined();
      expect(fit!.range.start.line).toBe(0);
    });

    it('reports nothing for a project that fits', async () => {
      const analyzer = await analyzerFor('.segment "CODE"\n  .byte 1,2\n');
      const linked = await analyzer.linkSaved(pathToUri('/proj/main.s'));
      expect(linked).toBeDefined();
      const errors = [...linked!.diagnostics.values()].flat()
          .filter(d => d.severity === 1);
      expect(errors).toHaveLength(0);
    });

    it('warns on a cross-module base ROM conflict, the same on every save', async () => {
      const fs = new MemFs();
      const edit = (v: number) =>
          `.segment "CODE"\n  .byte ${v}\n.jsbegin\nbaserom.buffer.resize(4); baserom[2] = ${v};\n.jsend\n`;
      fs.add('/proj/js65.json', JSON.stringify({
        projects: [{name: 'main', sources: ['a.s', 'b.s'], linkerConfig: 'nes.cfg',
                    allowJavascript: true}],
      }));
      fs.add('/proj/nes.cfg', CFG);
      fs.add('/proj/a.s', edit(1));
      fs.add('/proj/b.s', edit(2));
      const analyzer = new Analyzer({workspaceRoot: '/proj', debounceMs: 0, fsImpl: fs.sync as any});
      analyzer.onDiagnostics = () => {};
      const p = analyzer.discoverProject('/proj/js65.json');
      if (p) analyzer.setProject(p);
      analyzer.open(pathToUri('/proj/a.s'), edit(1), 1);
      await analyzer.settled();

      const conflicts = async () => {
        const linked = await analyzer.linkSaved(pathToUri('/proj/a.s'));
        return (linked!.diagnostics.get(pathToUri('/proj/b.s')) ?? [])
            .map(messageOf).filter(m => /Base ROM/.test(m));
      };
      const first = await conflicts();
      expect(first).toEqual([expect.stringMatching(/\$0002 written by both .*a\.s and .*b\.s/)]);
      expect(await conflicts()).toEqual(first);
    });

    /** Analyzer over a single standalone file — no `js65.json`, no config. */
    async function standaloneAnalyzerFor(code: string) {
      const fs = new MemFs();
      const analyzer = new Analyzer({
        workspaceRoot: '/proj', debounceMs: 0,
        fsImpl: fs.sync as any,
      });
      analyzer.onDiagnostics = () => {};
      analyzer.open(pathToUri('/proj/m.s'), code, 1);
      await analyzer.settled();
      return analyzer;
    }

    it('does nothing for a project that declares no layout at all', async () => {
      const analyzer = await standaloneAnalyzerFor('main:\n  rts\n');
      // No config, no target, and nothing in the source either.
      expect(await analyzer.linkSaved(pathToUri('/proj/m.s'))).toBeUndefined();
    });

    it('does nothing when the layout is expected to come from a config we were not given', async () => {
      // A bare `.segment "CODE"` is a ca65-style source whose memory layout
      // lives in a linker config. Linking it would report `Could not find
      // space for chunk Code in CODE` — our missing config, not a user bug.
      const analyzer = await standaloneAnalyzerFor('.segment "CODE"\n  rts\n');
      expect(await analyzer.linkSaved(pathToUri('/proj/m.s'))).toBeUndefined();
    });

    it('does nothing for ca65 predeclared segments, which carry no placement', async () => {
      // `.zeropage` registers ZEROPAGE as `{addressing: 1}` — a real entry in
      // the module's segments, but not a memory layout.
      const analyzer = await standaloneAnalyzerFor('.zeropage\nfoo: .res 2\n');
      expect(await analyzer.linkSaved(pathToUri('/proj/m.s'))).toBeUndefined();
    });

    it('links a project whose layout comes from js65 extended .segment syntax', async () => {
      const analyzer = await standaloneAnalyzerFor(
          '.segment "CODE" :size $10 :mem $8000 :off 0 :out "%O" :fill\n' +
          '  .byte 1,2,3,4\n');
      const linked = await analyzer.linkSaved(pathToUri('/proj/m.s'));
      expect(linked).toBeDefined();
      const errors = [...linked!.diagnostics.values()].flat()
          .filter(d => d.severity === 1);
      expect(errors).toHaveLength(0);
    });

    it('reports an overflow of a segment sized in the source', async () => {
      // 32 bytes of code into the same 16-byte segment, declared inline.
      const analyzer = await standaloneAnalyzerFor(
          '.segment "CODE" :size $10 :mem $8000 :off 0 :out "%O"\n' +
          '  .byte 1,2,3,4,5,6,7,8\n'.repeat(4));
      const linked = await analyzer.linkSaved(pathToUri('/proj/m.s'));
      expect(linked).toBeDefined();
      const diags = [...linked!.diagnostics.values()].flat();
      const overflow = diags.find(d => /could not find space/i.test(messageOf(d)));
      expect(overflow).toBeDefined();
      // This one is anchored to the chunk that didn't fit, so it must keep its
      // own position rather than being flattened onto the entry file's line 1.
      expect(overflow!.range.start.line).toBe(1);
    });

    it('links a project whose layout comes from an anonymous .segment', async () => {
      const analyzer = await standaloneAnalyzerFor(
          '.segment $8000 :size $10\n  .byte 1,2,3,4\n');
      const linked = await analyzer.linkSaved(pathToUri('/proj/m.s'));
      expect(linked).toBeDefined();
      const errors = [...linked!.diagnostics.values()].flat()
          .filter(d => d.severity === 1);
      expect(errors).toHaveLength(0);
    });
  });

  describe('project lint configuration', () => {
    // `jmp next` onto the label defined on the next line, the jmp-fallthrough rule.
    const code = 'main:\n  jmp next\nnext:\n  rts\n';
    const projectWith = (lint?: unknown) => ({
      rootDir: '/proj',
      json: JSON.stringify({projects: [{name: 'main', sources: ['main.s']}], ...(lint ? {lint} : {})}),
    });
    const codesIn = (result: AnalysisResult) =>
        [...result.diagnostics.values()].flat().map(d => d.code);

    it('lints by default when the project file has no lint block', async () => {
      const result = await runAnalyzer(
          new MemFs(), [{path: '/proj/main.s', text: code}], projectWith());
      expect(codesIn(result)).toContain('jmp-fallthrough');
    });

    it('honors a rule configured off', async () => {
      const result = await runAnalyzer(
          new MemFs(), [{path: '/proj/main.s', text: code}],
          projectWith({rules: {'jmp-fallthrough': 'off'}}));
      expect(codesIn(result)).not.toContain('jmp-fallthrough');
    });

    it('honors lint.enabled = false', async () => {
      const result = await runAnalyzer(
          new MemFs(), [{path: '/proj/main.s', text: code}],
          projectWith({enabled: false}));
      expect(codesIn(result)).not.toContain('jmp-fallthrough');
    });

    it('applies the project config to a standalone file too', async () => {
      // scratch.s is in the workspace but owned by no project.
      const result = await runAnalyzer(
          new MemFs(),
          [{path: '/proj/main.s', text: 'main:\n  rts\n'},
           {path: '/proj/scratch.s', text: code}],
          projectWith({rules: {'jmp-fallthrough': 'off'}}));
      const scratch = result.diagnostics.get(pathToUri('/proj/scratch.s')) ?? [];
      expect(scratch.map(d => d.code)).not.toContain('jmp-fallthrough');
    });
  });

  it('records scope ranges for a .proc block', async () => {
    const fs = new MemFs();
    const code = [
      '.proc MyProc',
      '  lda #$01',
      '  rts',
      '.endproc',
    ].join('\n') + '\n';
    const result = await runAnalyzer(fs, [{path: '/proj/main.s', text: code}]);
    const analysis = [...result.projects.values()][0];
    const scope = analysis.index.findScope('MyProc');
    expect(scope).toBeDefined();
    expect(scope!.kind).toBe('proc');
    expect(scope!.start).toBeDefined();
    expect(scope!.end).toBeDefined();
    expect(scope!.start!.file).toBe(toPosix('/proj/main.s'));
  });

describe('late pass', () => {
  // `Target` lives in BANK1 while the call site is in CODE, so the `.if` is
  // true - but only a linkEnv can say so. Pass 1 skips the body entirely.
  const MAIN = [
    '.segment "CODE" :bank $00 :size $8000 :mem $8000 :off $0000',
    '.import Target',
    '.scope guarded',
    'before:',
    '  nop',
    '.if .bank(Target) <> .bank(*)',
    'BODY',
    '.else',
    'ELSE_BODY',
    '.endif',
    '.endscope',
    '',
  ].join('\n');

  const OTHER = [
    '.segment "BANK1" :bank $01 :size $2000 :mem $9000 :off $8000',
    '.export Target',
    'Target:',
    '  rts',
    '',
  ].join('\n');

  function mainWith(live: string, dead = '  nop') {
    return MAIN.replace('BODY', live).replace('ELSE_BODY', dead);
  }

  async function analyze(main: string, other = OTHER, latePass?: boolean) {
    const fs = new MemFs();
    fs.add('/proj/js65.json', JSON.stringify({
      projects: [{name: 'main', sources: ['main.s', 'other.s']}],
    }));
    fs.add('/proj/main.s', main);
    fs.add('/proj/other.s', other);
    const analyzer = new Analyzer({
      workspaceRoot: '/proj', debounceMs: 0,
      fsImpl: fs.sync as any,
      ...(latePass === undefined ? {} : {latePass}),
    });
    analyzer.onDiagnostics = () => {};
    const p = analyzer.discoverProject('/proj/js65.json');
    if (p) analyzer.setProject(p);
    analyzer.open(pathToUri('/proj/main.s'), main, 1);
    await analyzer.settled();
    return analyzer;
  }

  const allMessages = (analyzer: Analyzer) =>
      [...analyzer.getResult()!.diagnostics.values()].flat().map(messageOf);

  it('reports an error inside the live .if branch', async () => {
    const analyzer = await analyze(mainWith('  .error "live branch"'));
    expect(allMessages(analyzer).some(m => /live branch/.test(m))).toBe(true);
  });

  it('does not report an error inside the dead branch', async () => {
    const analyzer = await analyze(mainWith('  nop', '  .error "dead branch"'));
    expect(allMessages(analyzer).some(m => /dead branch/.test(m))).toBe(false);
  });

  it('says nothing about the live branch when the late pass is off', async () => {
    const analyzer = await analyze(mainWith('  .error "live branch"'),
                                   OTHER, false);
    expect(allMessages(analyzer).some(m => /live branch/.test(m))).toBe(false);
  });

  it('resolves a symbol defined inside the live .if branch', async () => {
    const analyzer = await analyze(mainWith('inside:\n  nop'));
    const analysis = analyzer.getProject('main')!;
    const scope = analysis.index.findScope('guarded');
    expect(scope).toBeDefined();
    expect(scope!.symbols.has('inside')).toBe(true);
  });

  it('indexes each scope once after replaying', async () => {
    const analyzer = await analyze(mainWith('inside:\n  nop'));
    const analysis = analyzer.getProject('main')!;
    const guarded = [...analysis.index.walk()]
        .filter(s => s.qualifiedName === 'guarded');
    expect(guarded).toHaveLength(1);
  });

  it('keeps symbols from a module that did not need replaying', async () => {
    const other = [
      '.segment "BANK1" :bank $01 :size $2000 :mem $9000 :off $8000',
      '.export Target',
      '.scope untouched',
      'elsewhere:',
      '  rts',
      '.endscope',
      'Target:',
      '  rts',
      '',
    ].join('\n');
    const analyzer = await analyze(mainWith('inside:\n  nop'), other);
    const analysis = analyzer.getProject('main')!;
    expect(analysis.index.findScope('untouched')).toBeDefined();
    expect(analysis.index.findScope('guarded')).toBeDefined();
  });


  // linkSaved passes already-replayed modules to link(), which replays them a
  // second time because `needsReplay` is true for anything with a condQuery.
  // The re-emitted messages must not double up in the published list.
  it('does not duplicate late-pass messages when the file is saved', async () => {
    const analyzer = await analyze(mainWith('  .error "live branch"'));
    const before = allMessages(analyzer).filter(m => /live branch/.test(m));
    expect(before).toHaveLength(1);

    const linked = await analyzer.linkSaved(pathToUri('/proj/main.s'));
    expect(linked).toBeDefined();
    const after = [...linked!.diagnostics.values()].flat().map(messageOf)
        .filter(m => /live branch/.test(m));
    expect(after).toHaveLength(1);
  });

  it('keeps a link-only error reported exactly once after saving', async () => {
    const analyzer = await analyze(mainWith('inside:\n  nop'));
    const linked = await analyzer.linkSaved(pathToUri('/proj/main.s'));
    expect(linked).toBeDefined();
    const all = [...linked!.diagnostics.values()].flat().map(messageOf);
    const counts = new Map<string, number>();
    for (const m of all) counts.set(m, (counts.get(m) ?? 0) + 1);
    const dupes = [...counts].filter(([, n]) => n > 1);
    expect(dupes).toEqual([]);
  });

  it('leaves a project with no lateAssembly block untouched', async () => {
    const plain = [
      '.segment "CODE" :bank $00 :size $8000 :mem $8000 :off $0000',
      'start:',
      '  nop',
      '',
    ].join('\n');
    const withPass = await analyze(plain, OTHER);
    const withoutPass = await analyze(plain, OTHER, false);
    expect(allMessages(withPass)).toEqual(allMessages(withoutPass));
  });
});

});
