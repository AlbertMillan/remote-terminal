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
