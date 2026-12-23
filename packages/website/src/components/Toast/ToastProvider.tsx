import { createContext, useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { XIcon } from '@phosphor-icons/react/dist/ssr';

export type ToastVariant = 'success' | 'error' | 'info';

export type ToastItem = {
  id: string;
  // ReactNode rather than string so a message can carry an inline link (e.g. the
  // docs link on a "bucket is not empty" error).
  message: React.ReactNode;
  variant: ToastVariant;
  duration: number;
};

type ToastOptions = {
  duration?: number;
};

type ToastAPI = {
  success: (message: React.ReactNode, options?: ToastOptions) => void;
  error: (message: React.ReactNode, options?: ToastOptions) => void;
  info: (message: React.ReactNode, options?: ToastOptions) => void;
};

type ToastContextValue = {
  toast: ToastAPI;
};

export const ToastContext = createContext<ToastContextValue | null>(null);

const DEFAULT_DURATION = 4000;

/** How long the fade-out plays before a dismissed toast leaves the DOM; matches toast.css. */
const EXIT_DURATION = 200;

/** The status leads as a small dot in its colour, so the message carries the toast. */
const variantDotClassName: Record<ToastVariant, string> = {
  success: 'bg-success-accent',
  error: 'bg-error-accent',
  info: 'bg-info-accent',
};

function ToastEntry({ item, onDismiss }: { item: ToastItem; onDismiss: (id: string) => void }) {
  const [leaving, setLeaving] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  // Time left before auto-dismiss, carried across pauses.
  const remaining = useRef(item.duration);

  // Auto-dismiss, held while the pointer or focus is on the toast, so a message
  // with a link in it does not vanish while it is being read.
  const paused = hovered || focused;
  useEffect(() => {
    if (paused || leaving) return;
    const startedAt = Date.now();
    const timer = setTimeout(() => setLeaving(true), remaining.current);
    return () => {
      clearTimeout(timer);
      remaining.current -= Date.now() - startedAt;
    };
  }, [paused, leaving]);

  // Leaves the DOM once its fade-out has played.
  useEffect(() => {
    if (!leaving) return;
    const timer = setTimeout(() => onDismiss(item.id), EXIT_DURATION);
    return () => clearTimeout(timer);
  }, [leaving, item.id, onDismiss]);

  return (
    <div
      data-testid="toast"
      data-toast-variant={item.variant}
      className={`toast-item ${leaving ? 'toast-item--leaving' : ''}`}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={(event) => {
        // Focus moving between the toast's own link and close button is not leaving it.
        if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false);
      }}
    >
      <span className="toast-status" aria-hidden="true">
        <span className={`toast-status-dot ${variantDotClassName[item.variant]}`} />
      </span>
      <p className="toast-message">{item.message}</p>
      <button
        type="button"
        className="toast-close"
        onClick={() => setLeaving(true)}
        aria-label="Dismiss notification"
      >
        <XIcon width={12} height={12} weight="bold" />
      </button>
    </div>
  );
}

export function ToastProvider({ children }: { children: React.ReactNode }) {
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  // Use a ref for incrementing IDs to avoid stale closures in the toast API
  const counterRef = useRef(0);

  const dismiss = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const addToast = useCallback(
    (message: React.ReactNode, variant: ToastVariant, options?: ToastOptions) => {
      counterRef.current += 1;
      const id = `toast-${counterRef.current}`;
      const duration = options?.duration ?? DEFAULT_DURATION;

      setToasts((prev) => [...prev, { id, message, variant, duration }]);
    },
    [],
  );

  const toast: ToastAPI = useMemo(
    () => ({
      success: (message, options) => addToast(message, 'success', options),
      error: (message, options) => addToast(message, 'error', options),
      info: (message, options) => addToast(message, 'info', options),
    }),
    [addToast],
  );

  const contextValue = useMemo(() => ({ toast }), [toast]);

  return (
    <ToastContext.Provider value={contextValue}>
      {children}
      <div
        data-testid="toast-container"
        className="toast-container"
        aria-live="polite"
        aria-atomic="false"
      >
        {toasts.map((item) => (
          <ToastEntry key={item.id} item={item} onDismiss={dismiss} />
        ))}
      </div>
    </ToastContext.Provider>
  );
}
