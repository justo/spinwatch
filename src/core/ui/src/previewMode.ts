// The gallery owns a separate document. Links back to the app start with a fresh store.
export const isPreview = import.meta.env.DEV && /^\/preview\/?$/.test(window.location.pathname);
