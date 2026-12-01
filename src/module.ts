
// SPDX-License-Identifier: MPL-2.0

import type { Expr } from './expr.ts';
import type { SourceInfo } from './token.ts';
import type { AssemblerOptions, SymbolDefine } from './options.ts';
import type { AssemblyAction } from './libassembler.ts';
import type { SourceLog } from './tokenstream.ts';


// export interface Substitution {
//   offset: number;
//   size: number;
//   expr: Expr;
// }

export interface Substitution {
  /** Offset into the chunk to substitute the expression into. */
  offset: number;
  /** Number of bytes to substitute. */
  size: number;
  /** Expression to substitute. */
  expr: Expr;
  /** Truncate the value to the correct range. */
  forceRange?: boolean;
}

export type AssertAction = 'warning' | 'error' | 'ldwarning' | 'lderror';

export interface Assertion {
  expr: Expr;
  action: AssertAction;
  message?: string;
  pc?: number;
}

// Default is "allow"
export type OverwriteMode = 'forbid' | 'allow' | 'require';

// Default is declarationOrder
export type PlacementMode = 'declarationOrder' | 'any' | 'all';

/** Fields shared by Chunk (Uint8Array data) and ChunkNum (number[] data). */
interface BaseChunk {
  /** Human-readable identifier. */
  name?: string;
  /** Which segments this chunk may be located in. */
  segments: string[];
  /** Absolute address of the start of the chunk, if not relocatable. */
  org?: number;
  /** Alignment constraint (a power of two) the linker must place this chunk on */
  align?: number;
  /** Substitutions to insert into the data. */
  subs?: Substitution[];
  /** Assertions within this chunk. Each expression must be nonzero. */
  asserts?: Assertion[];
  /** How overwriting previously-written fixed-position data is handled. */
  overwrite?: OverwriteMode; // NOTE: only set programmatically?
  /** Where the chunk's first byte came from. Debug builds only. */
  source?: SourceInfo;
  /** Labels within the chunk, mapped to byte offset. */
  labelIndex?: Map<string, number>;
  /** Source lines behind each run of bytes, in offset order. Debug builds only. */
  debugRuns?: DebugRun[];
  /** Tracks if the chunk is assigned to a segment in zeropage.
   * Defaults to abs (false) unless assigned by using .segment "whatever" : zeropage
   * to force the segment to use zeropage (or if the segment was defined in the
   * same compliation unit as zeropage)
   */
  zeropage?: boolean;
  /** Defines the rule used when placing in a segment */
  placement?: PlacementMode;
}

/**
 * Chunk whose data is a number array.
 * NOTE: While building this is a number array.  When serialized to disk, it
 * is a base64-encoded string.  When linking, it's a Uint8Array.
 */
export interface ChunkNum extends BaseChunk {
  data: number[];
}

/** Chunk whose data has been decoded to a Uint8Array (used while linking). */
export interface Chunk extends BaseChunk {
  data: Uint8Array;
}


export interface Symbol {
  /** Name to export this symbol as, for importing into other objects. */
  export?: string;
  // /** Index of the chunk this symbol is defined in. */
  // chunk?: number; // TODO - is this actually necessary?
  // /** Byte offset into the chunk for the definition. */
  // offset?: number;
  /** Value of the symbol. */
  expr?: Expr;
}

// export interface Segment {
//   name: string;
//   bank?: number;
//   size?: number;
//   offset?: number;
//   memory?: number;
//   addressing?: number;
//   default?: boolean;
//   free?: Array<readonly [number, number]>;
// }

export interface Segment {
  /** Name of the segment, as used in .segment directives. */
  name: string;
  /** Bank for the segment. */
  bank?: number;
  /** Segment size in bytes. */
  size?: number;
  /** Offset of the segment in the rom image. */
  offset?: number;
  /** Memory location of the segment in the CPU. */
  memory?: number;
  /** Address size. */
  addressing?: number;
  /** Address size. */
  fill?: number;
  /** Output file for the segment. Use "%O" for the main output file, or a filename. Empty/undefined means no output. */
  out?: string;
  /** Segment name where the output data goes. Lets you imitate the MEMORY/SEGMENT split from ca65 */
  load?: string;
  /** Similar to load but for the `org` address to write to. */
  run?: string;
  /** Alignment (a power of two) the segment start must satisfy. */
  align?: number;
  /** Alignment of the load position, when load != run. */
  alignLoad?: number;
  /** Fixed load address for when load != run */
  loadMem?: number;
  /** Occupies address space but emits no bytes (ld65 `type = bss`/`zp`). */
  bss?: boolean;
  /** Placed at `:mem` on top of whatever else is there without claiming the space */
  overwrite?: boolean;
  /** Declared `:ro` (true) or `:rw` (false) for the dbg file */
  readOnly?: boolean;
  /** Emit START/SIZE/LAST/LOAD/RUN/FILEOFFS symbols */
  define?: boolean;
  /** Drop the segment entirely if no chunks land in it. */
  optional?: boolean;
  /** Opt in to byte-pattern sharing during placement (js65 extension). */
  dedupe?: boolean;
  /** True if this segment is the "default" segment to use if no segment is defined */
  default?: boolean;
  /** Unallocated ranges (org), half-open [a, b). */
  free?: number[][];
  /** Linker is required to place data in ALL of the segments in the list */
  mirror?: string[];
  /** Linker places data in ANY ONE of the segments in the list */
  pool?: string[];
}

export const RESERVED_SEGMENT_PREFIX = '@';

export const ANON_SEGMENT_PREFIX = '@anon@';

/** Where an anonymous segment was declared, recovered from its name. */
export interface AnonSegmentSource {
  file: string;
  /** Undefined when the module was assembled without debug info. */
  line?: number;
}

export function anonSegmentName(file: string, line: number|undefined,
                                hash: string): string {
  return `${ANON_SEGMENT_PREFIX}${file}:${line ?? ''}:${hash}`;
}

// deno-lint-ignore no-namespace
export namespace Segment {
  export function isAnon(s: Segment|string): boolean {
    return (typeof s === 'string' ? s : s.name).startsWith(ANON_SEGMENT_PREFIX);
  }
  /** Parses the anonSegmentName into a file:line pair for slightly better error reporting */
  export function anonSource(s: Segment|string): AnonSegmentSource|undefined {
    const name = typeof s === 'string' ? s : s.name;
    if (!isAnon(name)) return undefined;
    const body = name.substring(ANON_SEGMENT_PREFIX.length);
    const hashAt = body.lastIndexOf(':');
    if (hashAt < 0) return undefined;
    const lineAt = body.lastIndexOf(':', hashAt - 1);
    if (lineAt < 0) return undefined;
    const file = body.substring(0, lineAt);
    const lineStr = body.substring(lineAt + 1, hashAt);
    if (!file) return undefined;
    if (lineStr && !/^\d+$/.test(lineStr)) return undefined;
    return {file, line: lineStr ? Number(lineStr) : undefined};
  }
  export function merge(a: Segment, b: Segment): Segment {
    const seg = {...a, ...b};
    const free = [...(a.free || []), ...(b.free || [])];
    if (free.length) seg.free = free;
    return seg;
  }
  export function includesOrg(s: Segment, addr: number): boolean {
    if (s.memory == null || s.size == null) return false;
    return addr >= s.memory && addr < (s.memory + s.size);
  }
}

// export interface Module {
//   chunks?: Chunk<Uint8Array>[],
//   symbols?: Symbol[],
//   segments?: Segment[],
// }

/** Bump whenever we touch this file */
export const MODULE_FORMAT_VERSION = 8;

/** A first pass size guess for an import whose addrsize the linker may know better. */
export interface LateAssemblySizeQuery {
  name: string;
  guess: 1|2;
  source?: SourceInfo;
}

/** Recorded for a `.if`/`.elseif` that couldn't be decided without a linker. */
export interface LateAssemblyCondQuery {
  source?: SourceInfo;
}

/** A name `.autoimport` inferred an `.import` for, and where it was referenced. */
export interface AutoImport {
  name: string;
  source?: SourceInfo;
}

/** The original source or actions supplied to the assembler. */
export type LateAssemblyInput =
  | { type: 'source', code: string, name: string }
  | { type: 'actions', actions: AssemblyAction[], name: string };

/** Everything needed to re-assemble a module once the linker runs the late pass. */
export interface LateAssembly {
  sizeQueries: LateAssemblySizeQuery[];
  condQueries: LateAssemblyCondQuery[];
  /** Records whether global resolved to import or export for the late pass */
  globalKinds: Record<string, 'import'|'export'>;
  opts: AssemblerOptions;
  input?: LateAssemblyInput;
  /** Every `.include`/`.incbin` the first pass loaded. */
  files?: SourceLog;
  javascript?: JsReplay;
  /** `-D` defines applied before the input. */
  defines?: SymbolDefine[];
}

export interface JsReplay {
  files: SourceLog;
  directories?: Map<string, string[]>;
  baseRomLength?: number;
  baseRomSha1?: string;
  includePaths?: string[];
}

/** One contiguous run of bytes a JS block wrote into the base ROM. */
export interface RomPatchRun {
  offset: number;
  /** Named `data` so serializeModule base64-encodes it like chunk data. */
  data: Uint8Array;
}

/** Sparse base ROM edits made by one module's JS blocks, merged at link time. */
export interface RomPatch {
  /** ROM length when the module finished, which may be past the base ROM end. */
  newLength: number;
  /** Sorted by offset, non-overlapping, and within newLength. */
  runs: RomPatchRun[];
}

/** Code that a link-time block runs ahead of its body (for .jsmodule/.jsinclude). */
export interface JsPostSource {
  file: string;
  firstLine: number;
  /** `.jsmodule` name. Its text is left out since the linker has its own copy. */
  module?: string;
  /** `.jsinclude` contents, frozen at assembly time. */
  text?: string;
}

/** Code for the actual `.jspostbegin` block */
export interface JsPostBlock {
  /** 1-based line of the `.jspostbegin`. */
  line: number;
  body: string;
}

export interface JsPost {
  file: string;
  /** All of the jsinclude/module text imported */
  prelude: JsPostSource[];
  /** Each of the locations for the jspost blocks */
  blocks: JsPostBlock[];
}

/** A source file seen by the module. Sizes and times are filled in after assembly. */
export interface DebugFile {
  name: string;
  /** UTF-8 byte length for text, byte length for `.incbin`. */
  size: number;
  /** Seconds since the epoch, 0 when the frontend cannot stat. */
  mtime: number;
}

/** matches the line values from ld65 */
export const DEBUG_LINE_ASM = 0;
export const DEBUG_LINE_EXT = 1;
export const DEBUG_LINE_MACRO = 2;
export const DEBUG_LINE_MACPARAM = 3;

/** One source line. `count` is the macro or `.repeat` depth. */
export interface DebugLine {
  /** Index into `files`. */
  file: number;
  line: number;
  type: number;
  count: number;
}

/**
 * Bytes a set of lines produced: `[lineSet, offset, size, type]`.
 * `lineSet` indexes `Debug.lineSets`, `type` indexes `Debug.types` or is one
 * of the untyped markers below.
 */
export type DebugRun = [lineSet: number, offset: number, size: number, type: number];

export const DEBUG_RUN_UNTYPED = -1;
/** One instruction, untyped. Kept so the MLB can find opcodes. */
export const DEBUG_RUN_CODE = -2;

/** Bytes a scope owns: `[chunk, offset, size]`. Includes nested scopes. */
export type DebugScopeRun = [chunk: number, offset: number, size: number];

export interface DebugScope {
  name: string;
  /** Omitted for the module's root scope. */
  type?: 'scope'|'struct'|'enum';
  /** Index into `scopes`, omitted for the root. */
  parent?: number;
  size: number;
  /** Index into `syms` of the label of a `.proc`. */
  label?: number;
  runs: DebugScopeRun[];
}

export type DebugAddrSize = 'default'|'zeropage'|'absolute'|'far'|'long';

export interface DebugSym {
  name: string;
  /** Index into `scopes`. Absent for a cheap local, which has `parent`. */
  scope?: number;
  /** Index into `syms` of the label a cheap local hangs off. */
  parent?: number;
  addrsize: DebugAddrSize;
  size?: number;
  /** An `im` expression marks an import. */
  expr?: Expr;
  kind: 'lab'|'equ'|'imp';
  export?: boolean;
  /** Indices into `lines`. */
  defs?: number[];
  refs?: number[];
}

/** High level language symbol, written as a ld65 `csym`. */
export interface DebugCSym {
  name: string;
  /** Index into `scopes`. */
  scope: number;
  /** Type string in hex. */
  type: string;
  sc: 'auto'|'reg'|'static'|'ext';
  offs?: number;
  /** Index into `syms`. */
  sym?: number;
}

/** Tables that the `.dbg` writer needs. Present only with debug info on. */
export interface Debug {
  files: DebugFile[];
  lines: DebugLine[];
  /** Each entry lists the `lines` that share a run of bytes. */
  lineSets: number[][];
  /** Hex type strings used by runs. */
  types: string[];
  scopes: DebugScope[];
  syms: DebugSym[];
  hll: DebugCSym[];
  /** `.debuginfo off`: lines only, without spans. The other tables are empty. */
  lineOnly?: boolean;
}

export interface Module {
  /** .o format version this module was serialized with. */
  version?: number;
  /** Filename if loaded from a file, otherwise a user provided name */
  name?: string;
  /** All chunks, in a determinstic (indexable) order. */
  chunks?: Chunk[];
  /** All symbols, in a deterministic (indexable) order. */
  symbols?: Symbol[];
  /** All segments.  Indexed by name, but we don't use a map. */
  segments?: Segment[];
  /** All symbols from all scopes for debug purposes. */
  debugSymbols?: Symbol[];
  /** Files, lines, scopes and symbols for the `.dbg` writer. */
  debug?: Debug;
  /** Present only when a symbol's zp/abs size guess needs confirming. */
  lateAssembly?: LateAssembly;
  /** All undefined symbols turned into imports */
  autoImports?: AutoImport[];
  /** Present only when a JS block edited the base ROM. */
  romPatch?: RomPatch;
  /** Present only when the source had `.jspostbegin` blocks. */
  jsPost?: JsPost;
  additionalJsPosts?: JsPost[];
}
