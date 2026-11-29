// Secret storage abstraction.
//
// The ACTIVE driver is swappable per platform via setSecretStore():
//   Browser build (dev):  LocalSecretStore (localStorage) — loud UI warning.
//   Tauri desktop:        src/app/tauri.ts TauriSecretStore → macOS Keychain /
//                         Windows Credential Manager / freedesktop Secret
//                         Service (keyring crate, service
//                         "com.teachmeeverything.app").
//   iOS / Android (Expo): expo-secure-store → iOS Keychain / Android Keystore.
// See docs/ARCHITECTURE.md "Secrets strategy".

export interface SecretStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  del(key: string): Promise<void>;
}

class LocalSecretStore implements SecretStore {
  constructor(private prefix: string) {}
  async get(key: string) {
    return localStorage.getItem(this.prefix + key);
  }
  async set(key: string, value: string) {
    localStorage.setItem(this.prefix + key, value);
  }
  async del(key: string) {
    localStorage.removeItem(this.prefix + key);
  }
}

let driver: SecretStore = new LocalSecretStore("tme.secret.");

export function setSecretStore(s: SecretStore) {
  driver = s;
}

/** Facade — always call this; it forwards to the active platform driver. */
export const secrets: SecretStore = {
  get: (k) => driver.get(k),
  set: (k, v) => driver.set(k, v),
  del: (k) => driver.del(k),
};
