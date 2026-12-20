/**
 * useState that lives in the URL query string, so a filtered view survives a reload,
 * the back button and coming back to the page, and can be shared as a link.
 * The default value is left out of the URL to keep links short.
 */
import { useCallback } from 'react';
import { useSearchParams } from 'react-router-dom';

export function useUrlState<T extends string>(key: string, fallback: T): [T, (v: T) => void] {
  const [params, setParams] = useSearchParams();
  const value = (params.get(key) as T | null) ?? fallback;
  const set = useCallback((v: T) => {
    setParams((prev) => {
      const next = new URLSearchParams(prev);
      if (v === fallback || v === '') next.delete(key); else next.set(key, v);
      return next;
    }, { replace: true });
  }, [key, fallback, setParams]);
  return [value, set];
}
