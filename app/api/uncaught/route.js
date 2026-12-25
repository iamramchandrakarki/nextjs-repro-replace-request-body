export function GET() {
  setTimeout(() => {
    throw new Error("intentional timer throw (fail-fast policy self-check)");
  }, 10);
  return new Response("scheduled");
}
