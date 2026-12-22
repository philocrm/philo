/** Without trailing slashes. A loop, not a `/+$` pattern, which backtracks on a long run of them. */
export function trimTrailingSlashes(url: string): string {
  let end = url.length
  while (end > 0 && url[end - 1] === '/') end -= 1
  return url.slice(0, end)
}

/** A page under a configured base URL, however many slashes that ends in. */
export function urlUnder(base: string, path: string): string {
  return `${trimTrailingSlashes(base)}${path}`
}
