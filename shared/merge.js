// The one merge rule, used by both server and browser. It matches Excalidraw's own:
// higher version wins; on a tie, the lower versionNonce wins. Every device picks the
// same winner whatever order changes arrive in.
export function wins(a, b) {
  if (!b) return true;
  if (a.version !== b.version) return a.version > b.version;
  return a.versionNonce < b.versionNonce;
}

export const randomNonce = () => Math.floor(Math.random() * 2 ** 31);

// The canvas background is synced as a pretend element, so it gets the same merging,
// offline storage and version history as everything else.
export const SETTINGS_ID = '__settings';
