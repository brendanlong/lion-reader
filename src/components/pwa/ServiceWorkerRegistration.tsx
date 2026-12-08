"use client";

/**
 * Registers /sw.js (built from service-worker/index.ts) once the page has
 * loaded, so registration doesn't compete with the page's own requests.
 * Development builds skip it, since there's no built worker to serve.
 *
 * Also reloads the page when the browser comes back online.
 */

import { useEffect } from "react";

export function ServiceWorkerRegistration() {
  useEffect(() => {
    if (process.env.NODE_ENV !== "production" || !("serviceWorker" in navigator)) return;

    const register = () => {
      navigator.serviceWorker.register("/sw.js", { scope: "/" }).catch((error: unknown) => {
        console.error("Service worker registration failed:", error);
      });
    };
    if (document.readyState === "complete") {
      register();
    } else {
      window.addEventListener("load", register, { once: true });
    }

    const reload = () => location.reload();
    window.addEventListener("online", reload);
    return () => {
      window.removeEventListener("load", register);
      window.removeEventListener("online", reload);
    };
  }, []);

  return null;
}
