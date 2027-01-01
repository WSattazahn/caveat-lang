// Preserve the development entry point for existing receipt workflows.
process.argv.splice(2, 0, 'completion');
await import('../../kit/bin/caveat.mjs');
