/**
 * What a request's Fetch Metadata says it is: a browser caller at all, a document navigation, or a
 * static resource the page loads. Admission reads these; none of them authorizes anything alone.
 */
export function browserFetch(
  headers: Readonly<Record<string, string | undefined>>,
  pathname: string,
  method: string,
) {
  const read = method === "GET" || method === "HEAD";
  const dest = headers["sec-fetch-dest"] ?? "";
  return {
    browser: headers.origin !== undefined || headers["sec-fetch-site"] !== undefined,
    navigation:
      read &&
      (headers.accept ?? "").includes("text/html") &&
      (headers["sec-fetch-mode"] === "navigate" || ["document", "iframe"].includes(dest)),
    staticResource:
      read &&
      ((dest === "worker" &&
        headers["sec-fetch-site"] === "same-origin" &&
        /^\/assets\/[^/]+\.js$/i.test(pathname)) ||
        (["script", "style", "image", "font", "manifest"].includes(dest) &&
          (/\.(?:m?js|css|png|jpe?g|gif|svg|ico|woff2?|ttf|webmanifest|map)$/i.test(pathname) ||
            // The app's own manifest; never a general .json allowance.
            pathname === "/manifest.json"))),
  };
}
