#!/usr/bin/env node
// Native patches for AOT builds of Claude Code (bun build --compile --aot, image "BUNAOT01", darwin-arm64).
//   node aot.js scan|apply|revert|status --bin <path> [--patch <id>] [--json] [--no-continuity]
//   require('./aot.js').scan(file, id) -> { state, sites: [{ kind, offset, expect, write }], notes }
'use strict';
const fs = require('fs');
const { spawnSync } = require('child_process');

const SECTIONS = ['Functions', 'FunctionStarts', 'CodeGranules', 'InnerEntries', 'Frames', 'FrameMaps', 'ClosureWords', 'Positions', 'FaultSites', 'SideTables', 'SharedCodeCopies', 'Strings', 'LongStrings', 'Text', 'Identifiers', 'StringConstants', 'NamesOfSites', 'StringHeaders', 'RegExps', 'RegExpHashes', 'RegExpDetails', 'WebAssemblyDirectory', 'ProgramTables', 'StubAddresses', 'StubReturnSites', 'MethodTable', 'SlotHandlers', 'InlinedStrings'];
// format 6 (bun 1.5.0) added the InlinedStrings section; sizeof(ImageHeader) is asserted in AOTStoredStrings.cpp
const FORMATS = { 5: { sections: 27, headerSize: 576 }, 6: { sections: 28, headerSize: 584 } };
const F_16BIT = 1 << 24, F_NO_HEADER = 1 << 27, F_LISTED_HASH = 1 << 29, F_CODED = 0x80000000;

class Fail extends Error {}
const fail = (msg) => { throw new Fail(msg); };
const hex = (n) => '0x' + n.toString(16);
const le = (w) => Buffer.from([w & 0xff, (w >>> 8) & 0xff, (w >>> 16) & 0xff, w >>> 24]).toString('hex');

class Image {
  constructor(buf) {
    this.buf = buf;
    if (buf.length < 4096 || buf.readUInt32LE(0) !== 0xfeedfacf || buf.readUInt32LE(4) !== 0x0100000c) fail('not a thin Mach-O arm64 binary');
    this.at = this.findHeader();
    const u32 = (o) => buf.readUInt32LE(this.at + o), u64 = (o) => Number(buf.readBigUInt64LE(this.at + o));
    this.formatVersion = u32(72);
    const format = FORMATS[this.formatVersion];
    if (!format) fail('image format ' + this.formatVersion + ' is not one this tool reads (' + Object.keys(FORMATS).join(', ') + ')');
    this.size = u64(32); this.codeOffset = u64(40); this.executableSize = u64(64);
    this.sections = {};
    SECTIONS.slice(0, format.sections).forEach((name, i) => {
      const offset = u32(112 + 8 * i), size = u32(116 + 8 * i);
      if (offset + size > this.size) fail('section ' + name + ' runs past the image');
      this.sections[name] = { offset: this.at + offset, size };
    });
    const counts = 112 + 8 * format.sections;
    this.numberOfFunctions = u32(counts);
    this.functionsEnd = u32(counts + 8);
    const numbers = format.headerSize - 28; // ImageNumberRanges, last member of the header
    this.numberOfPlacedConstants = u32(numbers + 24);
    this.codeFile = this.at + this.codeOffset;
    this.code = this.words(this.codeFile, Math.floor(Math.min(this.executableSize, buf.length - this.codeFile) / 4));
    const sc = this.sectionWords('StringConstants');
    this.constants = sc.subarray(0, sc.length - this.numberOfPlacedConstants);
    this.records = this.sectionWords('StringHeaders');
    this.listed = this.sectionWords('LongStrings');
    if (u64(56) !== 0) fail('image is not position independent (StringHeaders would hold 24-byte headers, not records)');
    this.readFunctionStarts();
  }
  findHeader() {
    const magic = Buffer.from('BUNAOT01'), found = [];
    for (let at = this.buf.indexOf(magic); at >= 0; at = this.buf.indexOf(magic, at + 8)) {
      if (at % 512) continue;
      const size = Number(this.buf.readBigUInt64LE(at + 32)), code = Number(this.buf.readBigUInt64LE(at + 40));
      if (size && size % 16384 === 0 && code && code % 16384 === 0 && code < size && size <= this.buf.length - at) found.push(at);
    }
    if (found.length !== 1) fail('expected one BUNAOT01 image, found ' + found.length + ' (no AOT image means a JS-source build: use patch-bin.js)');
    return found[0];
  }
  words(fileOffset, count) {
    if ((this.buf.byteOffset + fileOffset) % 4 === 0) return new Uint32Array(this.buf.buffer, this.buf.byteOffset + fileOffset, count);
    const copy = new Uint32Array(count);
    for (let i = 0; i < count; ++i) copy[i] = this.buf.readUInt32LE(fileOffset + 4 * i);
    return copy;
  }
  sectionWords(name) { const s = this.sections[name]; return this.words(s.offset, s.size >>> 2); }
  readFunctionStarts() { // FunctionStarts in AOTImageFormat.h: byte offsets into the code
    const n = this.numberOfFunctions, s = this.sections.FunctionStarts;
    const stepWords = (n + 2) >>> 1;
    const groups = this.words(s.offset + 4 * stepWords, (s.size >>> 2) - stepWords);
    const starts = new Uint32Array(n);
    for (let f = 0; f < n; ++f) {
      const g = groups[f >>> 5];
      starts[f] = g & 0x80000000 ? groups[(g & 0x7fffffff) + (f & 31)] : g + this.buf.readUInt16LE(s.offset + 2 * f);
    }
    for (let f = 0; f < n; ++f) if (starts[f] % 4 || (f && starts[f] <= starts[f - 1]) || starts[f] >= this.functionsEnd) fail('function starts are not aligned and increasing');
    if (this.functionsEnd > this.code.length * 4) fail('functions run past the code');
    this.starts = starts;
  }
  functionOf(offset) {
    let lo = 0, hi = this.numberOfFunctions - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >>> 1; if (this.starts[mid] <= offset) lo = mid; else hi = mid - 1; }
    return lo;
  }
  rangeOf(f) { return [this.starts[f], f + 1 < this.numberOfFunctions ? this.starts[f + 1] : this.functionsEnd]; }
  isFunctionStart(offset) { return offset < this.functionsEnd && this.starts[this.functionOf(offset)] === offset; }
  listedRange(at) { const w = this.listed[at]; return w & 0xff ? [w >>> 8, w & 0xff] : [this.listed[at + 1], this.listed[at + 2]]; }
  textOfConstant(c) { // ImageText::stringConstant + view, position-independent form
    let offset, length, is16 = false;
    if (c < this.numberOfPlacedConstants) { const w = this.constants[c]; offset = w >>> 7; length = w & 0x7f; }
    else {
      const word = this.constants[c], number = word & 0xffffff;
      if (!word) return null;
      if (word & F_NO_HEADER) {
        if ((word & F_CODED) && !(word & F_LISTED_HASH)) return null; // prefix-coded text: not needed for landmarks
        [offset, length] = this.listedRange(number); is16 = !!(word & F_16BIT);
      } else {
        const range = this.records[2 * number], flags = this.records[2 * number + 1];
        is16 = !!(flags & F_16BIT);
        if (range & 0xff) { offset = range >>> 8; length = range & 0xff; }
        else if (!flags) return null;
        else [offset, length] = this.listedRange(range >>> 8);
      }
    }
    const start = this.sections.Text.offset + offset;
    return this.buf.toString(is16 ? 'utf16le' : 'latin1', start, start + length * (is16 ? 2 : 1));
  }
  constants_(test) { const out = []; for (let c = 0; c < this.constants.length; ++c) { const t = this.textOfConstant(c); if (t !== null && test(t)) out.push(c); } return out; }
  constantOf(text) { const found = this.constants_((t) => t === text); if (found.length !== 1) fail('string constant ' + JSON.stringify(text) + ': ' + found.length + ' matches'); return found[0]; }
  constantsStarting(prefix) { const found = this.constants_((t) => t.startsWith(prefix)); if (!found.length) fail('no string constant starts ' + JSON.stringify(prefix)); return found; }
  // movz xR, #lo ; movk xR, #hi, lsl #16 ; bl <stub that makes the string cell>
  loadsOf(...numbers) {
    const want = new Map(numbers.map((n) => [n, []])), code = this.code, end = this.functionsEnd >>> 2;
    for (let i = 0; i + 2 < end; ++i) {
      const a = code[i];
      if ((a & 0xffe00000) >>> 0 !== 0xd2800000) continue;
      const b = code[i + 1];
      if ((b & 0xffe0001f) >>> 0 !== (0xf2a00000 | (a & 31)) >>> 0) continue;
      const value = ((a >>> 5) & 0xffff) | (((b >>> 5) & 0xffff) << 16);
      const hits = want.get(value >>> 0);
      if (hits && this.isBL(code[i + 2])) hits.push({ offset: i * 4, register: a & 31 });
    }
    return want;
  }
  immediateAt(o) { // value of  movz xR, #lo ; movk xR, #hi, lsl #16
    const a = this.code[o >>> 2], b = this.code[(o + 4) >>> 2];
    return (a & 0xffe00000) >>> 0 === 0xd2800000 && (b & 0xffe0001f) >>> 0 === (0xf2a00000 | (a & 31)) >>> 0 ? (((a >>> 5) & 0xffff) | (((b >>> 5) & 0xffff) << 16)) >>> 0 : -1;
  }
  isBL(w) { return (w & 0xfc000000) >>> 0 === 0x94000000; }
  isB(w) { return (w & 0xfc000000) >>> 0 === 0x14000000; }
  target26(offset) { const w = this.code[offset >>> 2]; return offset + (((w & 0x3ffffff) << 6) >> 6) * 4; }
  callersOf(target) {
    const out = [], code = this.code, end = this.functionsEnd >>> 2, t = target >>> 2;
    for (let i = 0; i < end; ++i) { const w = code[i]; if (((w & 0xfc000000) >>> 0 === 0x94000000 || (w & 0xfc000000) >>> 0 === 0x14000000) && i + (((w & 0x3ffffff) << 6) >> 6) === t) out.push({ offset: i * 4, isCall: this.isBL(w) }); }
    return out;
  }
  fileOffset(codeOffset) { return this.codeFile + codeOffset; }
}

const MOV_X0_UNDEFINED = 0xd2800140; // mov x0, #0xa   (JSValue undefined)
const MOV_X1_UNDEFINED = 0xd2800141;
const MOV_X0_FALSE = 0xb27f07e0;     // mov x0, #6     (JSValue false), the encoding the compiler itself emits
const MOV_X0_TRUE = 0xb2400be0;      // mov x0, #7
const SUB_X1_X0_6 = 0xd1001801, CMP_X1_1 = 0xf100043f; // boxed-boolean check on x0, followed by b.hi <not a boolean>
const PROLOGUE = [0xa9bf7bfd, 0x910003fd];
const RET = 0xd65f03c0;
const NE = 1, HI = 8;

const isCond = (w, cond) => (w & 0xff00001f) >>> 0 === (0x54000000 | cond);
const target19 = (image, o) => o + ((((image.code[o >>> 2] >>> 5) & 0x7ffff) << 13) >> 13) * 4;
const target14 = (image, o) => o + ((((image.code[o >>> 2] >>> 5) & 0x3fff) << 18) >> 18) * 4;
const isTbzW0Bit0 = (w) => (w & 0xfff8001f) >>> 0 === 0x36000000;
const isTbnzW0Bit0 = (w) => (w & 0xfff8001f) >>> 0 === 0x37000000;
const readsBoolean = (image, o) => image.code[(o + 4) >>> 2] === SUB_X1_X0_6 && image.code[(o + 8) >>> 2] === CMP_X1_1 && isCond(image.code[(o + 12) >>> 2], HI);

// A call to one of the two predicates, or the constant that replaces it. Anything else at a classified place is abnormal.
function slotAt(image, o) {
  const w = image.code[o >>> 2];
  if (w === MOV_X0_FALSE) return { offset: o, patched: true };
  if (!image.isBL(w)) return null;
  const target = image.target26(o);
  if (!image.isFunctionStart(target) || image.code[target >>> 2] !== PROLOGUE[0] || image.code[(target + 4) >>> 2] !== PROLOGUE[1]) return null;
  return { offset: o, patched: false, target, word: w };
}
const site = (image, kind, group, slot, write) => ({ kind, group, patched: slot.patched, codeOffset: hex(slot.offset), offset: image.fileOffset(slot.offset), expect: slot.patched ? null : le(slot.word), write: le(write) });
const publish = (sites) => sites.map(({ kind, codeOffset, offset, expect, write }) => ({ kind, codeOffset, offset, expect, write }));

// model: <enum factory>(aliases) -> <string factory>(). Only the two factories' argument registers differ, and the
// builder's shape guard after the call falls back to a generic .optional(), which accepts a string schema.
function deriveSubagentModel(image) {
  const cType = image.constantOf('The type of specialized agent to use for this task');
  const cModel = image.constantsStarting('Optional model override for this agent.');
  const cEffort = image.constantsStarting('Reasoning effort for this agent.');
  const loads = image.loadsOf(cType, ...cModel, ...cEffort);
  const loadedIn = (numbers) => new Set(numbers.flatMap((n) => loads.get(n).map((l) => image.functionOf(l.offset))));
  const builders = [...loadedIn([cType])].filter((fn) => loadedIn(cModel).has(fn) && loadedIn(cEffort).has(fn));
  if (builders.length !== 1) fail('schema builder: ' + builders.length + ' functions load all three descriptions');
  const f = builders[0], [start, end] = image.rangeOf(f), code = image.code;
  const inF = (o) => o >= start && o < end;
  const one = (numbers, name) => { const l = numbers.flatMap((n) => loads.get(n).filter((x) => inF(x.offset))); if (l.length !== 1) fail(name + ' is loaded ' + l.length + ' times in the schema builder'); return l[0].offset; };
  const aType = one([cType], 'subagent_type description'), aModel = one(cModel, 'model description'), aEffort = one(cEffort, 'effort description');
  if (!(aType < aModel && aModel < aEffort)) fail('descriptions are not in the order subagent_type, model, effort');

  // string() is inlined at description, prompt and subagent_type; each has the slow path  mov x0, #undefined ; bl <wrapper> ; b <join>
  const slow = [];
  for (let o = start; o + 8 < end; o += 4) {
    if (code[o >>> 2] !== MOV_X0_UNDEFINED || !image.isBL(code[(o + 4) >>> 2]) || !image.isB(code[(o + 8) >>> 2])) continue;
    const callee = image.target26(o + 4), join = image.target26(o + 8);
    if (image.isFunctionStart(callee) && join < aType && join > start) slow.push({ offset: o, callee, join });
  }
  const counts = new Map(); for (const s of slow) counts.set(s.callee, (counts.get(s.callee) || 0) + 1);
  const wrappers = [...counts].filter(([, n]) => n >= 2);
  if (wrappers.length !== 1) fail('string factory: ' + wrappers.length + ' candidates (' + [...counts].map(([t, n]) => hex(t) + 'x' + n).join(', ') + ')');
  const stringFactory = wrappers[0][0];
  // the sibling subagent_type: its join is the return address of the inlined fast call, and the wrapper calls the same callee
  const sibling = slow.filter((s) => s.callee === stringFactory).sort((a, b) => b.join - a.join)[0], fast = sibling.join - 4;
  if (!image.isBL(code[fast >>> 2])) fail('the string slow path does not rejoin after a call');
  const fastCallee = image.target26(fast);
  let guarded = false; for (let o = fast - 32; o < fast; o += 4) if (isCond(code[o >>> 2], NE) && target19(image, o) === sibling.offset) guarded = true;
  if (!guarded) fail('no guard in front of the inlined string call branches to its slow path');
  const [ws, we] = image.rangeOf(image.functionOf(stringFactory));
  let wrapperCallsFast = false; for (let o = ws; o < we; o += 4) if (image.isBL(code[o >>> 2]) && image.target26(o) === fastCallee) wrapperCallsFast = true;
  if (!wrapperCallsFast) fail('the string factory wrapper does not call the inlined string callee');

  const factoryCalls = (from, to) => {
    const out = [];
    for (let o = from; o < to; o += 4) {
      if (!image.isBL(code[o >>> 2]) || code[(o - 4) >>> 2] !== MOV_X1_UNDEFINED) continue;
      const callee = image.target26(o), setsX0 = code[(o - 8) >>> 2];
      if (!image.isFunctionStart(callee)) continue;
      const fromRegister = (setsX0 & 0xffe0ffff) >>> 0 === 0xaa0003e0; // mov x0, xN
      if (fromRegister || setsX0 === MOV_X0_UNDEFINED) out.push({ offset: o, callee, patched: !fromRegister });
    }
    return out;
  };
  const forModel = factoryCalls(aType, aModel), forEffort = factoryCalls(aModel, aEffort);
  if (forModel.length !== 1 || forEffort.length !== 1) fail('enum factory call: ' + forModel.length + ' for model, ' + forEffort.length + ' for effort');
  const call = forModel[0], enumFactory = forEffort[0].callee;
  if (forEffort[0].patched || enumFactory === stringFactory) fail('effort is not built by an enum factory');

  // a wrong schema type must end in the same generic .optional() the sibling's guard falls back to
  const classes = [];
  const fallback = (o, name) => {
    const cls = code[(o + 8) >>> 2];
    if (code[(o + 4) >>> 2] !== 0xb840c001 || (cls & 0xffe0001f) >>> 0 !== 0x12800002 || code[(o + 12) >>> 2] !== 0x6b02003f || !isCond(code[(o + 16) >>> 2], NE)) fail(name + ': no shape guard after the call');
    classes.push(cls);
    const to = target19(image, o + 16);
    if (!inF(to) || code[to >>> 2] !== 0xaa0003e8 || !image.isBL(code[(to + 4) >>> 2])) fail(name + ': the shape guard has no generic fallback');
    return image.target26(to + 4);
  };
  if (fallback(fast, 'subagent_type') !== fallback(call.offset, 'model')) fail('subagent_type and model fall back to different .optional() stubs');
  if (classes[0] === classes[1]) fail('the model guard expects the string class already');
  if (!image.isBL(code[(aType - 4) >>> 2])) fail('no call in front of the subagent_type description');
  const optional = image.target26(aType - 4);
  let sameOptional = false; for (let o = call.offset + 20; o < aModel; o += 4) if (image.isBL(code[o >>> 2]) && image.target26(o) === optional) sameOptional = true;
  if (!sameOptional) fail('model does not reach the .optional() that subagent_type uses');
  if (Math.abs(stringFactory - call.offset) >= 2 ** 27) fail('string factory is out of branch range');

  const facts = { schemaBuilder: { function: f, start: hex(start), end: hex(end) }, enumFactory: hex(enumFactory), stringFactory: hex(stringFactory), call: hex(call.offset) };
  const bl = (0x94000000 | (((stringFactory - call.offset) >> 2) & 0x3ffffff)) >>> 0;
  const arg = code[(call.offset - 8) >>> 2];
  if (call.patched && call.callee === stringFactory) return { state: 'patched', facts, sites: [] };
  if (call.patched || call.callee !== enumFactory) fail('model is half patched or built by an unknown factory (' + hex(call.callee) + ')');
  if (arg !== 0xaa0103e0 || code[(call.offset - 12) >>> 2] !== 0xaa0003f3) fail('the alias array does not reach the enum factory the known way');
  return {
    state: 'unpatched', facts,
    sites: [
      { kind: 'model:argument', codeOffset: hex(call.offset - 8), offset: image.fileOffset(call.offset - 8), expect: le(arg), write: le(MOV_X0_UNDEFINED) },
      { kind: 'model:factory', codeOffset: hex(call.offset), offset: image.fileOffset(call.offset), expect: le(code[call.offset >>> 2]), write: le(bl) },
    ],
  };
}

// Code Mode asks two module-local predicates, <gw>() and <3p>(), whether the connection is a gateway or a third-party
// provider. Each classified call is replaced by the constant false; the predicates themselves are left alone because a
// scan of direct calls cannot rule out indirect callers.
function deriveCodeModeGateway(image, { continuity = true } = {}) {
  const c = {};
  for (const name of ['unprefixed_tools', 'engine', 'credentials', 'provider', 'provider_moved', 'compliance', 'restart_without_mode', 'model']) c[name] = image.constantOf(name);
  c.sent = image.constantOf('Nothing was sent. This session was in ');
  const continues = new Set(image.constantsStarting(", so for now it can't continue on this cloud provider"));
  image.constantsStarting("it isn't offered yet through a gateway or proxy"); // the refusal belongs to Code Mode
  const loads = image.loadsOf(...Object.values(c)), code = image.code;
  const has = (fn, name) => loads.get(c[name]).some((l) => image.functionOf(l.offset) === fn);

  // bl gw ; bl <truthiness> ; b.ne refusal ; bl 3p ; sub ; cmp ; b.hi ; tbnz w0, #0, refusal
  const pairs = [];
  for (const r of loads.get(c.provider)) {
    const fn = image.functionOf(r.offset), [s, e] = image.rangeOf(fn);
    for (let q = s; q + 28 < e; q += 4) {
      if (!image.isBL(code[(q + 4) >>> 2]) || !isCond(code[(q + 8) >>> 2], NE) || target19(image, q + 8) !== r.offset) continue;
      if (!readsBoolean(image, q + 12) || !isTbnzW0Bit0(code[(q + 28) >>> 2]) || target14(image, q + 28) !== r.offset) continue;
      const gw = slotAt(image, q), tp = slotAt(image, q + 12);
      if (!gw || !tp) fail('provider refusal at ' + hex(q) + ' has an unknown instruction where a predicate call belongs');
      pairs.push({ fn, gw, tp, truth: image.target26(q + 4) });
    }
  }
  const kindOf = (fn) => {
    const named = [has(fn, 'engine') && 'eligibility', has(fn, 'provider_moved') && 'later', has(fn, 'restart_without_mode') && 'close'].filter(Boolean);
    if (named.length > 1) fail('function ' + fn + ' is ' + named.join(' and '));
    if (!has(fn, 'compliance')) fail('function ' + fn + ' refuses "provider" without "compliance"');
    if (named[0] === 'eligibility' && !(has(fn, 'unprefixed_tools') && has(fn, 'credentials'))) fail('eligibility lost its other reasons');
    if (!named.length && !(has(fn, 'model') && has(fn, 'credentials'))) fail('function ' + fn + ' is not the policy review');
    return named[0] || 'review';
  };
  for (const p of pairs) p.kind = kindOf(p.fn);
  const kinds = pairs.map((p) => p.kind).sort().join(',');
  if (kinds !== 'close,eligibility,later,review') fail('provider refusals: expected one each of eligibility, review, later, close; found ' + (kinds || 'none'));
  if (new Set(pairs.map((p) => p.truth)).size !== 1 || image.isFunctionStart(pairs[0].truth)) fail('the four refusals do not share one truthiness stub');
  const truth = pairs[0].truth;

  // closeVeto: bl 3p ; sub ; cmp ; b.hi ; tbz w0, #0, <undefined> ; "provider" ; bl ; b ; mov x0, #undefined
  const vetoes = [];
  for (const r of loads.get(c.provider)) {
    const a = r.offset - 20, fn = image.functionOf(r.offset), [s, e] = image.rangeOf(fn);
    if (a < s || (e - s) / 4 > 28 || !readsBoolean(image, a) || code[(a + 16) >>> 2] !== 0x360000a0) continue;
    if (!image.isBL(code[(r.offset + 8) >>> 2]) || code[(r.offset + 12) >>> 2] !== 0x14000002 || code[(r.offset + 16) >>> 2] !== MOV_X0_UNDEFINED) continue;
    const tp = slotAt(image, a);
    if (!tp) fail('veto at ' + hex(a) + ' has an unknown instruction where the predicate call belongs');
    vetoes.push(tp);
  }
  if (vetoes.length !== 1) fail('close veto: ' + vetoes.length + ' matches');

  // sent guard: bl 3p ; sub ; cmp ; b.hi ; tbnz w0, #0, <"Nothing was sent. This session was in …">
  const sents = [];
  for (const l of loads.get(c.sent)) {
    const [ss, se] = image.rangeOf(image.functionOf(l.offset));
    for (let o = ss; o + 16 < se; o += 4) {
      if (!readsBoolean(image, o) || !isTbnzW0Bit0(code[(o + 16) >>> 2])) continue;
      const to = target14(image, o + 16);
      if (l.offset !== to + 24 || !continues.has(image.immediateAt(to + 16)) || !isCond(code[(to + 12) >>> 2], NE)) continue;
      const tp = slotAt(image, o);
      if (!tp) fail('sent guard at ' + hex(o) + ' has an unknown instruction where the predicate call belongs');
      if (!sents.some((x) => x.offset === o)) sents.push(tp);
    }
  }
  if (sents.length !== 1) fail('sent guard: ' + sents.length + ' matches');

  const agree = (slots, name) => { const t = new Set(slots.filter((x) => !x.patched).map((x) => x.target)); if (t.size > 1) fail(name + ' sites call ' + t.size + ' different functions'); return t.size ? [...t][0] : null; };
  const gateway = agree(pairs.map((p) => p.gw), '<gw>');
  const thirdParty = agree([...pairs.map((p) => p.tp), vetoes[0], sents[0]], '<3p>');
  if (gateway !== null && gateway === thirdParty) fail('<gw> and <3p> are the same function');

  // census: a direct call of either predicate that is not a classified site is a new refusal or consumer
  const known = new Map();
  for (const p of pairs) { known.set(p.gw.offset, p.kind + ':gw'); known.set(p.tp.offset, p.kind + ':3p'); }
  known.set(vetoes[0].offset, 'veto:3p'); known.set(sents[0].offset, 'sent:3p');
  const strays = [];
  const census = (target, name) => { if (target !== null) for (const x of image.callersOf(target)) { if (!x.isCall) fail(name + ' is jumped to from ' + hex(x.offset)); if (!known.has(x.offset)) strays.push(x.offset); } };
  census(gateway, '<gw>'); census(thirdParty, '<3p>');
  // resume gate: bl 3p ; sub ; cmp ; b.hi ; tbz w0, #0, <else> ; mov x0, #true ; … ret. It has no string of its own, so it
  // is the one remaining caller; once replaced it is only recognised by this exact shape being unique in the code.
  const isResume = (o) => {
    if (!readsBoolean(image, o) || !isTbzW0Bit0(code[(o + 16) >>> 2]) || code[(o + 20) >>> 2] !== MOV_X0_TRUE) return false;
    const to = target14(image, o + 16);
    let ret = o + 24; while (ret < o + 56 && code[ret >>> 2] !== RET && !image.isBL(code[ret >>> 2]) && !image.isB(code[ret >>> 2])) ret += 4;
    return code[ret >>> 2] === RET && to === ret + 4 && image.functionOf(to) === image.functionOf(o) && image.isBL(code[to >>> 2]);
  };
  const unknown = strays.filter((o) => !isResume(o));
  if (unknown.length) fail('unclassified use of a provider predicate at ' + unknown.map(hex).join(', ') + ' (a new refusal or consumer: re-derive)');
  let resumes = strays;
  if (!resumes.length) for (let o = 0, end = image.functionsEnd; o + 24 < end; o += 4) if (code[o >>> 2] === MOV_X0_FALSE && isResume(o)) resumes.push(o);
  if (resumes.length !== 1) fail('resume gate: ' + resumes.length + ' matches');
  const resume = slotAt(image, resumes[0]);
  if (!resume || (!resume.patched && resume.target !== thirdParty)) fail('resume gate does not call <3p>');

  const sites = [];
  for (const kind of ['eligibility', 'review', 'later', 'close']) { const p = pairs.find((x) => x.kind === kind); sites.push(site(image, kind + ':gw', 'launch', p.gw, MOV_X0_FALSE), site(image, kind + ':3p', 'launch', p.tp, MOV_X0_FALSE)); }
  sites.push(site(image, 'veto:3p', 'launch', vetoes[0], MOV_X0_FALSE), site(image, 'sent:3p', 'continuity', sents[0], MOV_X0_FALSE), site(image, 'resume:3p', 'continuity', resume, MOV_X0_FALSE));
  const launch = sites.filter((x) => x.group === 'launch'), cont = sites.filter((x) => x.group === 'continuity');
  const all = (xs, v) => xs.every((x) => x.patched === v);
  const facts = { gateway: gateway === null ? null : hex(gateway), thirdParty: thirdParty === null ? null : hex(thirdParty), truthStub: hex(truth), classified: sites.map((x) => x.kind + '@' + x.codeOffset + (x.patched ? '=false' : '')) };
  if (all(launch, false) && all(cont, false)) return { state: 'unpatched', facts, sites: publish(continuity ? sites : launch) };
  if (all(launch, true) && (all(cont, true) || all(cont, false))) return { state: 'patched', facts: { ...facts, continuity: all(cont, true) }, sites: [] };
  fail('partly patched: ' + sites.filter((x) => x.patched).map((x) => x.kind).join(', ') + ' are replaced, the rest are not');
}

const PATCHES = { 'subagent-model': deriveSubagentModel, 'code-mode-gateway': deriveCodeModeGateway };
const sidecarPath = (file, id) => file + '.rtk-' + id + '.json';
const key = (sites) => sites.map((s) => s.kind + ':' + s.offset + ':' + s.expect + ':' + s.write).sort().join(' ');
const WORD = /^[0-9a-f]{8}$/;
function readSidecar(file, id) {
  let side;
  try { side = JSON.parse(fs.readFileSync(sidecarPath(file, id), 'utf8')); } catch (e) { return null; }
  const ok = side && side.patch === id && side.aot && typeof side.aot === 'object' && Array.isArray(side.sites) && side.sites.length
    && side.sites.every((s) => s && typeof s.kind === 'string' && Number.isSafeInteger(s.offset) && s.offset > 0 && s.offset % 4 === 0 && WORD.test(s.expect) && WORD.test(s.write) && s.expect !== s.write)
    && new Set(side.sites.map((s) => s.offset)).size === side.sites.length;
  return ok ? side : null;
}

function derive(buf, id, opts) {
  try { return PATCHES[id](new Image(buf), opts); } catch (e) { if (!(e instanceof Fail)) throw e; return { state: 'abnormal', facts: {}, sites: [], notes: [e.message] }; }
}

// state: unpatched | patched | abnormal. A sidecar, when present, has to agree with the bytes and with the structure.
function scan(file, id, opts = {}) {
  if (!PATCHES[id]) throw new Error('no AOT implementation of ' + id);
  const buf = fs.readFileSync(file);
  const r = { file, patch: id, notes: [], ...derive(buf, id, opts) };
  const abnormal = (note) => { r.state = 'abnormal'; r.sites = []; r.notes.push(note); return r; };
  if (!fs.existsSync(sidecarPath(file, id))) {
    if (r.state === 'patched') r.notes.push('no sidecar: recognised by structure only (callers cannot be recounted), revert needs the backup');
    return r;
  }
  const side = readSidecar(file, id);
  if (!side) return abnormal('the sidecar is not a valid AOT sidecar for this patch');
  const have = side.sites.map((s) => buf.toString('hex', s.offset, s.offset + s.write.length / 2));
  const written = have.every((h, i) => h === side.sites[i].write), original = have.every((h, i) => h === side.sites[i].expect);
  if (original && r.state === 'unpatched') { r.notes.push('stale sidecar: the binary is unpatched'); return r; }
  if (!written || r.state !== 'patched') return abnormal('sidecar and binary disagree (' + (r.state === 'patched' ? 'bytes differ from the sidecar' : 'structure says ' + r.state) + ')');
  // the original bytes are only trusted if putting them back yields exactly the scan that wrote the sidecar
  for (const s of side.sites) buf.write(s.expect, s.offset, 'hex');
  const before = derive(buf, id, side.aot.options || {});
  if (before.state !== 'unpatched' || key(before.sites) !== key(side.sites)) return abnormal('the sidecar does not restore a binary this scan recognises');
  r.sidecar = side;
  return r;
}

function resign(file) {
  if (process.platform !== 'darwin') return;
  spawnSync('codesign', ['--remove-signature', file]);
  if (spawnSync('codesign', ['--force', '--sign', '-', file]).status !== 0) throw new Error('codesign failed');
  if (spawnSync('codesign', ['--verify', file]).status !== 0) throw new Error('codesign --verify failed');
}
function writeSites(file, sites, from, to) {
  const fd = fs.openSync(file, 'r+');
  try {
    for (const s of sites) { const got = Buffer.alloc(s[from].length / 2); fs.readSync(fd, got, 0, got.length, s.offset); if (got.toString('hex') !== s[from]) throw new Error('bytes at ' + s.offset + ' are not what was expected'); }
    for (const s of sites) fs.writeSync(fd, Buffer.from(s[to], 'hex'), 0, s[to].length / 2, s.offset);
  } finally { fs.closeSync(fd); }
}
const mode = (continuity) => (continuity ? 'with the continuity sites (11)' : 'without the continuity sites (9)');
function apply(file, id, opts = {}) {
  const before = scan(file, id, opts);
  if (before.state === 'patched') {
    // a silent no-op would let someone believe the continuity sites were switched off or on
    const want = opts.continuity !== false;
    if (id === 'code-mode-gateway' && before.facts.continuity !== want) throw new Error(id + ': already patched ' + mode(before.facts.continuity) + ', asked for ' + mode(want) + ': revert, then apply again');
    return { ...before, changed: false };
  }
  if (before.state !== 'unpatched') throw new Error(id + ': state=' + before.state + ', refusing to patch (' + before.notes.join('; ') + ')');
  const backup = file + '.bak.' + Math.floor(Date.now() / 1000);
  fs.copyFileSync(file, backup);
  writeSites(file, before.sites, 'expect', 'write');
  fs.writeFileSync(sidecarPath(file, id), JSON.stringify({ patch: id, aot: { options: opts }, sites: before.sites }, null, 2));
  resign(file);
  const after = scan(file, id, opts);
  if (after.state !== 'patched' || !after.sidecar) throw new Error(id + ': self-verify failed (state=' + after.state + '; ' + after.notes.join('; ') + ')');
  return { ...after, changed: true, backup, written: before.sites.length };
}
function revert(file, id) {
  const before = scan(file, id);
  if (before.state !== 'patched') throw new Error(id + ': state=' + before.state + ', nothing to revert');
  if (!before.sidecar) throw new Error(id + ': no sidecar, original bytes are not inferred from a patched binary: restore the .bak backup');
  writeSites(file, before.sidecar.sites, 'write', 'expect');
  fs.rmSync(sidecarPath(file, id));
  resign(file);
  const after = scan(file, id, before.sidecar.aot.options || {});
  if (after.state !== 'unpatched') throw new Error(id + ': revert verification failed (state=' + after.state + ')');
  return { ...after, changed: true, restored: before.sidecar.sites.length };
}
function isAot(file) { try { new Image(fs.readFileSync(file)); return true; } catch (e) { if (e instanceof Fail) return /image format|position independent|section|function/.test(e.message); throw e; } }

module.exports = { scan, apply, revert, isAot, ids: Object.keys(PATCHES) };

if (require.main === module) {
  const argv = process.argv.slice(2), command = argv[0];
  const flag = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
  const bin = flag('--bin'), only = flag('--patch'), json = argv.includes('--json'), opts = argv.includes('--no-continuity') ? { continuity: false } : {};
  const usage = () => { console.error('usage: aot.js scan|apply|revert|status --bin <path> [--patch ' + Object.keys(PATCHES).join('|') + '] [--json] [--no-continuity]'); process.exit(2); };
  if (!bin || !['scan', 'apply', 'revert', 'status'].includes(command) || (only && !PATCHES[only])) usage();
  const ids = only ? [only] : Object.keys(PATCHES), out = [];
  let bad = 0;
  for (const id of ids) {
    let r;
    try { r = command === 'apply' ? apply(bin, id, id === 'code-mode-gateway' ? opts : {}) : command === 'revert' ? revert(bin, id) : scan(bin, id, id === 'code-mode-gateway' ? opts : {}); }
    catch (e) { r = { patch: id, state: 'error', notes: [e.message], sites: [] }; }
    if (r.state === 'abnormal' || r.state === 'error') bad++;
    out.push(r);
    if (!json) {
      console.log(id + ': ' + r.state + (r.state === 'patched' && id === 'code-mode-gateway' ? ' ' + mode(r.facts.continuity) : '') + (r.changed ? (r.written ? ' (wrote ' + r.written + ' sites, backup ' + r.backup + ')' : ' (restored ' + r.restored + ' sites)') : ''));
      for (const s of r.sites) console.log('  ' + s.kind.padEnd(16) + ' code ' + s.codeOffset + '  file ' + s.offset + '  ' + s.expect + ' -> ' + s.write);
      for (const n of r.notes) console.log('  note: ' + n);
    }
  }
  if (json) console.log(JSON.stringify(out, null, 1));
  process.exitCode = bad ? 1 : 0; // process.exit() was seen to hang once in node 24 teardown with the image buffers alive
}
