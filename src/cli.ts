const command = process.argv[2];

if (command === "resolve") {
  await import("./resolve.ts");
} else if (command === "collect") {
  await import("./collect.ts");
} else if (command === "review") {
  const { review } = await import("./review.ts");
  await review();
} else if (command === "publish") {
  await import("./publish.ts");
} else {
  console.error("Usage: redline <resolve|collect|review|publish>");
  process.exitCode = 1;
}
