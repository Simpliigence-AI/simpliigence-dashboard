export const initials = (s: string) => s.split(/[\s\-.@_]+/).filter(Boolean).map((w) => w[0]).join('').slice(0, 2).toUpperCase();
