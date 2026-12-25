// Loaded into a process before it starts: its clock runs 8 times too fast, so that half a minute of waiting takes 4 seconds.
const real = Date.now, start = real()
Date.now = () => start + (real() - start) * 8
