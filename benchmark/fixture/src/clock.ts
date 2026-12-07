/** Injectable clock so time-dependent rules can be tested. */
export const clock = {
  now: (): number => Date.now(),
};
