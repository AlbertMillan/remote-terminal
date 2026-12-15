/** Copy text: the async clipboard first, then the selection fallback plain HTTP still allows. */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* refused (insecure origin, no permission): try the fallback */
  }
  // The fallback has to focus a textarea to select it; give focus back afterwards, or the
  // terminal stops taking keystrokes (this is the normal path over plain HTTP).
  const previous = document.activeElement as HTMLElement | null;
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = typeof document.execCommand === 'function' && document.execCommand('copy');
    ta.remove();
    previous?.focus?.();
    return ok;
  } catch {
    previous?.focus?.();
    return false;
  }
}

/**
 * Copy a PNG. Takes the promise, not the image: the item has to be handed over while the
 * click still counts as one (Safari refuses it after an await), and the PNG is painted
 * meanwhile. No fallback exists for images: over plain HTTP, or where the browser has no
 * `ClipboardItem`, this answers false.
 */
export async function copyImage(png: Promise<Blob>): Promise<boolean> {
  try {
    if (!navigator.clipboard?.write || !globalThis.ClipboardItem) return false;
    await navigator.clipboard.write([new globalThis.ClipboardItem({ 'image/png': png })]);
    return true;
  } catch {
    return false;
  } finally {
    // Never leave a rejection nobody waits for: the write may have refused before reading it.
    png.catch(() => undefined);
  }
}
