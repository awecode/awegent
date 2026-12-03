// The deployment's config. createWorker(config) sets it once when the Worker starts, before any
// request; core modules read it through `config`. Tests set it with useConfig.

import type { AwegentConfig } from "./config.ts";
import type { AwegentPlugin } from "./plugin.ts";

export type ActiveConfig = AwegentConfig<string, AwegentPlugin>;

let active: ActiveConfig | null = null;

export function useConfig(value: ActiveConfig): void {
  active = value;
}

/** The active config. Reading it before useConfig throws, so a missing setup fails loudly. */
export const config: ActiveConfig = new Proxy({} as ActiveConfig, {
  get(_target, key) {
    if (!active) throw new Error("awegent config is not set: build the Worker with createWorker(config).");
    return active[key as keyof ActiveConfig];
  },
});
