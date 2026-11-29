// `express4` is Express 4.22 installed under an npm alias (Ch 13 Ex 3 compares it with Express 5).
// It has no types of its own; the API the lab uses is the same, so Express's are reused.
declare module 'express4' {
  import express from 'express';
  export default express;
}
