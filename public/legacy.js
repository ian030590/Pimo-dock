export function savedOrder(tab, key) {
  const current = localStorage.getItem(key);
  if (current != null) return current;
  const old = 'pmeverything.apps.' + tab;
  const value = localStorage.getItem(old);
  if (value != null) {
    localStorage.setItem(key, value);
    localStorage.removeItem(old);
  }
  return value;
}
