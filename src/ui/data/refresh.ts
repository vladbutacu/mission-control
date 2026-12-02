export function requestRefresh(): void {
  document.dispatchEvent(new CustomEvent("harness:refresh"));
}
