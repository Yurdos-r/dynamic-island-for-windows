// Once-a-second clock for the agent time readouts. It only runs while a live
// readout is on screen (see main-app.ts), so an idle island has no timer.
export function createAgentClock(onTick: () => void) {
  let timer: number | undefined;

  function schedule() {
    // Land just after the next whole second so every readout flips together.
    const delay = 1000 - (Date.now() % 1000) + 8;
    timer = window.setTimeout(() => {
      timer = undefined;
      onTick();
      schedule();
    }, delay);
  }

  function update(running: boolean) {
    if (running && timer === undefined) {
      schedule();
    } else if (!running && timer !== undefined) {
      window.clearTimeout(timer);
      timer = undefined;
    }
  }

  return {
    update,
    get running() {
      return timer !== undefined;
    }
  };
}
