import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { minify } from 'html-minifier-terser';

const root = resolve(import.meta.dirname, '..');
const publicDir = resolve(root, 'public');
const distDir = resolve(root, 'dist');

const [rawPrivacy, rawFavicon] = await Promise.all([
	readFile(resolve(publicDir, 'privacy.html'), 'utf8'),
	readFile(resolve(publicDir, 'favicon.svg'), 'utf8'),
]);

const [privacy, favicon] = await Promise.all([
	minify(rawPrivacy, {
		collapseWhitespace: true,
		removeComments: true,
		removeRedundantAttributes: true,
		minifyCSS: true,
	}),
	minify(rawFavicon, {
		collapseWhitespace: true,
		removeComments: true,
		minifyCSS: true,
	}),
]);

await rm(distDir, { recursive: true, force: true });
await mkdir(distDir, { recursive: true });
await Promise.all([
	writeFile(resolve(distDir, 'privacy.html'), `${privacy}\n`, 'utf8'),
	writeFile(resolve(distDir, 'favicon.svg'), `${favicon}\n`, 'utf8'),
	copyFile(resolve(publicDir, '_headers'), resolve(distDir, '_headers')),
]);
