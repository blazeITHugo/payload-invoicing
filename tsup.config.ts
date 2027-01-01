import { defineConfig } from 'tsup'

export default defineConfig({
  entry: {
    index: 'src/index.ts',
    collections: 'src/collections/index.ts',
    hooks: 'src/hooks/index.ts',
  },
  format: ['cjs', 'esm'],
  dts: true,
  clean: true,
  sourcemap: true,
  splitting: false,
  treeshake: true,
  external: ['payload', 'payload-payment-shared', '@payloadcms/db-postgres'],
})
