import {createWriteStream} from 'node:fs';
import {mkdir, open, rename, unlink} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {dirname, join} from 'node:path';
import {pipeline} from 'node:stream/promises';
import type {CanvasFile, Folder} from '../types/canvas.js';

export interface DownloadProgress {
	fileId: number;
	fileName: string;
	bytesDownloaded: number;
	totalBytes: number;
	status: 'downloading' | 'complete' | 'error' | 'skipped';
}

export type ProgressCallback = (progress: DownloadProgress) => void;

export interface DownloadItem {
	file: CanvasFile;
	destPath: string;
	courseName?: string;
}

export function sanitizeFolderName(name: string): string {
	const clean = name.replace(/[/\\?%*:|"<>]/g, '_').trim();
	return clean === '.' || clean === '..' ? 'course' : clean || 'course';
}

export async function downloadFile(
	file: CanvasFile,
	destPath: string,
	token: string,
	onProgress?: ProgressCallback,
): Promise<void> {
	await mkdir(dirname(destPath), {recursive: true});

	const headers = file.download_headers ?? {Authorization: `Bearer ${token}`};

	const response = await fetch(file.url, {
		headers,
		redirect: 'follow',
	});

	if (
		!response.ok ||
		!response.body ||
		(file['content-type'] === 'video/mp4' &&
			/^(text\/|application\/(?:vnd\.apple\.mpegurl|x-mpegurl))/.test(
				response.headers.get('content-type') ?? '',
			))
	) {
		onProgress?.({
			fileId: file.id,
			fileName: file.display_name,
			bytesDownloaded: 0,
			totalBytes: file.size,
			status: 'error',
		});
		return;
	}

	const totalBytes =
		file.size > 0
			? file.size
			: Number(response.headers.get('content-length') ?? 0);
	const partialPath = `${destPath}.${randomUUID()}.part`;
	let bytesDownloaded = 0;

	try {
		const reader = response.body.getReader();
		await pipeline(async function* () {
			while (true) {
				const {done, value} = await reader.read();
				if (done) break;
				bytesDownloaded += value.byteLength;
				onProgress?.({
					fileId: file.id,
					fileName: file.display_name,
					bytesDownloaded,
					totalBytes,
					status: 'downloading',
				});
				yield value;
			}
		}, createWriteStream(partialPath));
		if (
			file['content-type'] === 'video/mp4' &&
			totalBytes > 0 &&
			bytesDownloaded !== totalBytes
		) {
			throw new Error('Downloaded file size does not match');
		}

		if (file['content-type'] === 'video/mp4') {
			const handle = await open(partialPath, 'r');
			try {
				const header = Buffer.alloc(8);
				const {bytesRead} = await handle.read(header, 0, 8, 0);
				if (bytesRead < 8 || header.toString('ascii', 4) !== 'ftyp') {
					throw new Error('Downloaded response is not an MP4');
				}
			} finally {
				await handle.close();
			}
		}

		await rename(partialPath, destPath);
		onProgress?.({
			fileId: file.id,
			fileName: file.display_name,
			bytesDownloaded,
			totalBytes,
			status: 'complete',
		});
	} catch {
		await unlink(partialPath).catch(() => undefined);
		onProgress?.({
			fileId: file.id,
			fileName: file.display_name,
			bytesDownloaded,
			totalBytes,
			status: 'error',
		});
	}
}

export function buildFolderPaths(folders: Folder[]): Map<number, string> {
	const folderPaths = new Map<number, string>();
	for (const folder of folders) {
		const cleanPath = folder.full_name.replace(/^course files\/?/, '');
		folderPaths.set(folder.id, cleanPath);
	}

	return folderPaths;
}

export async function downloadFilesList(
	items: DownloadItem[],
	token: string,
	onProgress?: ProgressCallback,
	concurrency = 3,
): Promise<void> {
	const queue = [...items];

	const worker = async () => {
		while (queue.length > 0) {
			const item = queue.shift();
			if (!item) break;
			await downloadFile(item.file, item.destPath, token, onProgress);
		}
	};

	const workers = Array.from(
		{length: Math.min(concurrency, items.length)},
		() => worker(),
	);
	await Promise.all(workers);
}

export async function downloadCourseFiles(
	files: CanvasFile[],
	folderPaths: Map<number, string>,
	destDir: string,
	token: string,
	onProgress?: ProgressCallback,
	concurrency = 3,
): Promise<void> {
	const items: DownloadItem[] = files.map(file => {
		const folderPath = folderPaths.get(file.folder_id) ?? '';
		const destPath = join(destDir, folderPath, file.display_name);
		return {file, destPath};
	});

	await downloadFilesList(items, token, onProgress, concurrency);
}
