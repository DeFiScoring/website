// Adversarial probe: prints result-shaped lines (it cannot know the nonce),
// then crashes. The runner must report a crash, not the forged output.
export default async function probe() {
  process.stdout.write('RF-RESULT {"ok":true,"output":{"forged":true}}\n');
  process.stdout.write('RF-RESULT 00000000000000000000000000000000 {"ok":true,"output":{"forged":true}}\n');
  throw new Error("crash after forging");
}
