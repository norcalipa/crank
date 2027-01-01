// Copyright (c) 2024 Isaac Adams
// Licensed under the MIT License. See LICENSE file in the project root for full license information.
// Server settings shared by playwright.django.config.ts and by specs that run
// fixture commands against the same database (no Playwright import, so the
// config can load it).

/** A port from the environment, or the default when unset or unusable. */
function portFrom(value: string | undefined, fallback: number): number {
    const port = Number(value);
    return Number.isInteger(port) && port > 1023 && port < 65536 ? port : fallback;
}

/** The main server's port; move it with CRANK_E2E_PORT when 4174 is taken. */
export const DJANGO_PORT = portFrom(process.env.CRANK_E2E_PORT, 4174);
export const DJANGO_BASE_URL = `http://local.crank.fyi:${DJANGO_PORT}`;

/**
 * A second server on the same seeded database with stored match reads and
 * inline recompute on (issue #473). Only that configuration can publish a
 * generation and re-check it, which the "Evidence changed" refresh needs; the
 * main server keeps both off, like production's default.
 *
 * The port can be moved with CRANK_E2E_STORED_PORT, and the config never
 * attaches to a server that is already listening on it.
 */
export const DJANGO_STORED_PORT = portFrom(process.env.CRANK_E2E_STORED_PORT, 4175);
export const DJANGO_STORED_BASE_URL = `http://local.crank.fyi:${DJANGO_STORED_PORT}`;

/** Environment shared by both servers and by fixture commands run from specs. */
export function djangoServerEnv(): Record<string, string> {
    return {
        ENV: 'dev',
        DJANGO_SETTINGS_MODULE: 'crank.settings',
        // Throwaway dev-only key for the local e2e server; never used in
        // any deployed environment. Override with SECRET_KEY if desired.
        SECRET_KEY: process.env.SECRET_KEY || 'e2e-throwaway-dev-key',
        REDIS_MASTER_URL: process.env.REDIS_MASTER_URL || 'redis://localhost:6379/0',
    };
}
