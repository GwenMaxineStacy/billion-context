import { createHash } from "node:crypto";
import fs from "node:fs";

function digest(text: string): string {
    return createHash("sha256").update(text).digest("hex");
}

export function routeUnchanged(file: string, current: string): boolean {
    try {
        return fs.readFileSync(file + ".bili-last", "utf8").trim() === digest(current);
    } catch {
        return false;
    }
}

// Both the router and the later plugin stamp are managed writes. An edit
// between them can still contain the previous route, so snapshot it direct.
export function writeRoute(file: string, current: string, next: string, direct: () => string): void {
    const bak = file + ".bili-bak";
    if (!fs.existsSync(bak) || !routeUnchanged(file, current)) fs.writeFileSync(bak, direct());
    fs.writeFileSync(file, next);
    fs.writeFileSync(file + ".bili-last", digest(next) + "\n");
}

export function removeRouteSnapshots(file: string): void {
    fs.rmSync(file + ".bili-bak", { force: true });
    fs.rmSync(file + ".bili-last", { force: true });
}
