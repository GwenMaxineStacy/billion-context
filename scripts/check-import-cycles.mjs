#!/usr/bin/env node
// Static Tarjan SCC analyzer for runtime (non-type-only) import cycles in src/.
// Usage: node scripts/check-import-cycles.mjs [--max-cycles N] [--json]

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";

const root = process.cwd();
const files = execFileSync("git", ["ls-files", "--", "src"], { encoding: "utf8" })
    .split(/\r?\n/)
    .filter((f) => f.endsWith(".ts") && !f.endsWith(".d.ts"));
const fileSet = new Set(files);

// Match runtime value imports/exports only (skip `import type` and `export type`).
const IMPORT_LINE_RE = /^[ \t]*(?:import|export)\s+(?!type\b)(?:[^;\n]*?\bfrom\s+)?["'](\.[^"'\n]+)["']/gm;
const DYNAMIC_IMPORT_RE = /\bimport\s*\(\s*["'](\.[^"'\n]+)["']\s*\)/g;

function resolveRel(fromFile, spec) {
    let p = path.resolve(root, path.dirname(fromFile), spec);
    if (p.endsWith(".js")) p = p.slice(0, -3) + ".ts";
    else if (!p.endsWith(".ts")) p += ".ts";
    const rel = path.relative(root, p).split(path.sep).join("/");
    return fileSet.has(rel) ? rel : null;
}

const graph = new Map();
for (const f of files) {
    const text = readFileSync(path.join(root, f), "utf8");
    const deps = new Set();
    for (const re of [IMPORT_LINE_RE, DYNAMIC_IMPORT_RE]) {
        re.lastIndex = 0;
        let m;
        while ((m = re.exec(text)) !== null) {
            // Skip if all imported specifiers inside `{ ... }` are `type Foo`.
            const line = m[0];
            const brace = line.match(/\{([^}]*)\}/);
            if (brace && !line.match(/import\s+[A-Za-z_$*]/) && brace[1].split(",").map((s) => s.trim()).filter(Boolean).every((s) => s.startsWith("type "))) {
                continue;
            }
            const target = resolveRel(f, m[1]);
            if (target && target !== f) deps.add(target);
        }
    }
    graph.set(f, [...deps]);
}

// Tarjan's SCC algorithm
let index = 0;
const indices = new Map();
const lowlink = new Map();
const onStack = new Set();
const stack = [];
const sccs = [];

function strongConnect(v) {
    indices.set(v, index);
    lowlink.set(v, index);
    index++;
    stack.push(v);
    onStack.add(v);
    for (const w of graph.get(v) ?? []) {
        if (!indices.has(w)) {
            strongConnect(w);
            lowlink.set(v, Math.min(lowlink.get(v), lowlink.get(w)));
        } else if (onStack.has(w)) {
            lowlink.set(v, Math.min(lowlink.get(v), indices.get(w)));
        }
    }
    if (lowlink.get(v) === indices.get(v)) {
        const comp = [];
        let w;
        do {
            w = stack.pop();
            onStack.delete(w);
            comp.push(w);
        } while (w !== v);
        if (comp.length > 1) sccs.push(comp.sort());
    }
}

for (const f of files) {
    if (!indices.has(f)) strongConnect(f);
}
sccs.sort((a, b) => b.length - a.length);

const totalFilesInCycles = sccs.reduce((s, c) => s + c.length, 0);
const maxIdx = process.argv.indexOf("--max-cycles");
const maxAllowed = maxIdx >= 0 ? Number(process.argv[maxIdx + 1]) : null;

if (process.argv.includes("--json")) {
    console.log(JSON.stringify({ cycleCount: sccs.length, totalFilesInCycles, sccs }, null, 2));
} else {
    console.log(`Runtime import cycles: ${sccs.length} SCC(s), ${totalFilesInCycles} file(s) involved`);
    for (const [i, comp] of sccs.entries()) {
        console.log(`  SCC#${i + 1} (${comp.length}): ${comp.join(", ")}`);
    }
}

if (maxAllowed !== null && sccs.length > maxAllowed) {
    console.error(`FAIL: ${sccs.length} runtime import cycle(s) exceed budget ${maxAllowed}`);
    process.exit(1);
}
