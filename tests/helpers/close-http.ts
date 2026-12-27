import type { Server } from "node:http";

/** Fixtures only. Wait for actual close callbacks even if Windows releases
 * the last socket before delivering close. A missing callback fails the test. */
export async function closeHttpFixtures(...servers: Server[]): Promise<void> {
    await Promise.all(servers.map(server => new Promise<void>((resolve, reject) => {
        const address = JSON.stringify(server.address());
        const timer = setTimeout(() => reject(new Error(`HTTP fixture did not close: ${address}`)), 5_000);
        try {
            server.close(error => {
                clearTimeout(timer);
                if (error) reject(error);
                else resolve();
            });
            server.closeAllConnections();
        } catch (error) {
            clearTimeout(timer);
            reject(error);
        }
    })));
}
