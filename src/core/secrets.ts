// Secret storage abstraction.
//
// Browser build (M0): localStorage, with a loud UI warning. This is a
// placeholder ONLY for development.
//
// Native builds swap the driver — nothing above this interface changes:
//   iOS / macOS (Expo):  expo-secure-store  → iOS Keychain / macOS Keychain
//   Android (Expo):      expo-secure-store  → Android Keystore (EncryptedSharedPreferences)
//   Desktop (Tauri):     tauri-plugin-stronghold or keyring crate → OS keychain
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

export const secrets: SecretStore = new LocalSecretStore("tme.secret.");
