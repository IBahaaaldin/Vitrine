import { viteSingleFile } from 'vite-plugin-singlefile';
import { defineConfig } from 'vitest/config';

// Relative paths, so that the build works from any folder, including a GitHub Pages project.
// `--mode single` packs everything into one HTML file that also opens straight from disk.
export default defineConfig(({ mode }) => ({
  base: './',
  plugins: mode === 'single' ? [viteSingleFile()] : [],
  build: { target: 'es2023', outDir: mode === 'single' ? 'dist/single' : 'dist/site' },
  test: {
    include: ['test/**/*.test.ts'],
    execArgv: ['--disable-warning=ExperimentalWarning'],
    coverage: { include: ['src/engine/**'], reporter: ['text', 'html'] },
  },
}));
