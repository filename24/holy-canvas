import type {CanvasClient} from './client.js';
import type {CanvasFile, Folder} from '../types/canvas.js';
import {sanitizeFolderName} from '../utils/download.js';
import {isIP} from 'node:net';

interface ExternalToolSummary {
	id: number;
	name?: string;
	url?: string;
}

interface LearningXItemContentData {
	_id?: string;
	content_id?: string;
	content_type?: string;
	view_url?: string;
	thumbnail_url?: string;
	file_name?: string;
	title?: string;
	total_file_size?: number;
	original_file_length?: number;
	updated_at?: string;
	created_at?: string;
	last_updated_date?: string;
	registered_date?: string;
}

interface LearningXModuleItem {
	module_item_id: number;
	title: string;
	content_type: string;
	content_id: number;
	content_data?: {
		opened?: boolean;
		item_content_type?: string;
		item_content_id?: string;
		item_content_data?: LearningXItemContentData;
	};
}

interface LearningXModule {
	module_id: number;
	title: string;
	module_items?: LearningXModuleItem[];
}

function getCanvasOrigin(client: CanvasClient): string {
	const raw = client.getDomain();
	return raw.startsWith('http') ? raw : `https://${raw}`;
}

async function findModuleBuilderToolId(
	client: CanvasClient,
	courseId: number,
): Promise<number> {
	try {
		const tools = await client.getAll<ExternalToolSummary>(
			`/courses/${courseId}/external_tools`,
			{include_parents: 'true'},
		);
		const mbTool = tools.find(t => {
			const u = t.url?.toLowerCase() ?? '';
			const n = t.name?.toLowerCase() ?? '';
			return (
				u.includes('modulebuilder') ||
				u.includes('learningx') ||
				n.includes('강의콘텐츠') ||
				n.includes('주차학습')
			);
		});
		if (mbTool) {
			return mbTool.id;
		}
	} catch {
		// Fallback to default
	}

	return 297;
}

async function getLearningXToken(
	client: CanvasClient,
	courseId: number,
): Promise<string | null> {
	const origin = getCanvasOrigin(client);
	const toolId = await findModuleBuilderToolId(client, courseId);

	let launchUrl: string;
	try {
		const launchRes = await client.get<{url: string}>(
			`/courses/${courseId}/external_tools/sessionless_launch`,
			{
				id: String(toolId),
				url: `${origin}/learningx/lti/modulebuilder`,
			},
		);
		launchUrl = launchRes.url;
	} catch {
		return null;
	}

	try {
		const htmlRes = await fetch(launchUrl, {
			headers: {'User-Agent': 'Mozilla/5.0'},
		});
		const html = await htmlRes.text();
		const formActionMatch = /action="([^"]+)"/.exec(html);
		if (!formActionMatch) return null;

		const formAction = formActionMatch[1]!;
		const inputMatches = [
			...html.matchAll(/name="([^"]+)"[^>]*value="([^"]*)"/g),
		];
		const formData = new URLSearchParams();
		for (const match of inputMatches) {
			formData.append(match[1]!, match[2]!);
		}

		const postRes = await fetch(formAction, {
			method: 'POST',
			headers: {
				'User-Agent': 'Mozilla/5.0',
				'Content-Type': 'application/x-www-form-urlencoded',
			},
			body: formData.toString(),
		});

		const rawCookies = postRes.headers.get('set-cookie') ?? '';
		const m = /xn_api_token=([^;]+)/.exec(rawCookies);
		return m ? m[1]! : null;
	} catch {
		return null;
	}
}

async function resolveAssetDownloadUrl(
	icd: LearningXItemContentData,
	assetId: string,
): Promise<string> {
	const mediaUrl = icd.thumbnail_url ?? icd.view_url;
	if (!mediaUrl || !isTrustedVideoUrl(mediaUrl, mediaUrl)) return '';
	const mediaOrigin = new URL(mediaUrl).origin;
	let downloadUrl = `${mediaOrigin}/CommonsCore2/v2/services/download/${assetId}`;
	try {
		const metaRes = await fetch(
			`${mediaOrigin}/CommonsCore2/v2/contents/${assetId}`,
			{
				headers: {'User-Agent': 'Mozilla/5.0'},
			},
		);
		if (metaRes.ok) {
			const metaJson = (await metaRes.json()) as {
				result?: {download_url?: string};
			};
			if (metaJson.result?.download_url) {
				downloadUrl = metaJson.result.download_url;
			}
		}
	} catch {
		// Use default downloadUrl fallback
	}

	return downloadUrl;
}

function isTrustedVideoUrl(value: string, mediaUrl: string): boolean {
	try {
		const url = new URL(value);
		const mediaHost = new URL(mediaUrl).hostname;
		const domain = mediaHost.slice(mediaHost.indexOf('.') + 1);
		return (
			url.protocol === 'https:' &&
			!url.port &&
			!isIP(url.hostname.replaceAll('[', '').replaceAll(']', '')) &&
			url.hostname !== 'localhost' &&
			!url.hostname.endsWith('.localhost') &&
			(url.hostname === domain || url.hostname.endsWith(`.${domain}`))
		);
	} catch {
		return false;
	}
}

async function resolvePlaybackMp4Url(
	viewUrl: string,
	mediaUrl: string,
): Promise<string | null> {
	try {
		const page = await fetch(viewUrl, {
			headers: {Referer: `${new URL(viewUrl).origin}/`},
			redirect: 'error',
		});
		const html = await page.text();
		const contentPath = /var contentUri\s*=\s*['"]([^'"]+)['"]/.exec(html)?.[1];
		if (!contentPath) return null;

		const contentUrl = new URL(contentPath, viewUrl);
		if (!isTrustedVideoUrl(contentUrl.toString(), mediaUrl)) return null;
		const content = await fetch(contentUrl, {
			headers: {Referer: viewUrl},
			redirect: 'error',
		});
		const xml = await content.text();
		const direct = /<media_uri>(https:\/\/[^<]+\.mp4)<\/media_uri>/.exec(
			xml,
		)?.[1];
		const template =
			/<media_uri method="progressive" target="all">([^<]+)<\/media_uri>/.exec(
				xml,
			)?.[1];
		const media =
			/<main_media media_id="[^"]+">([^<]+\.mp4)<\/main_media>/.exec(xml)?.[1];
		const url =
			direct ??
			(template && media ? template.replace('[MEDIA_FILE]', media) : '');
		if (!url) return null;

		const parsed = new URL(url.replaceAll('&amp;', '&'));
		return isTrustedVideoUrl(parsed.toString(), mediaUrl)
			? parsed.toString()
			: null;
	} catch {
		return null;
	}
}

async function resolveVideo(
	icd: LearningXItemContentData,
	assetId: string,
): Promise<{url: string; size: number} | null> {
	const viewUrl = icd.view_url;
	const hostUrl = icd.thumbnail_url ?? viewUrl;
	if (
		!hostUrl ||
		!isTrustedVideoUrl(hostUrl, hostUrl) ||
		(viewUrl && !isTrustedVideoUrl(viewUrl, hostUrl))
	) {
		return null;
	}

	try {
		const {host} = new URL(hostUrl);
		const response = await fetch(
			`https://${host}/CommonsCore2/v2/contents/${assetId}`,
			{redirect: 'error'},
		);
		if (response.ok) {
			const data = (await response.json()) as {
				result?: {
					download_url?: string;
					extension?: string;
					is_original_file_deleted?: boolean;
					original_file_length?: number;
				};
			};
			const original = data.result;
			if (
				original?.extension?.toLowerCase() === 'mp4' &&
				!original.is_original_file_deleted &&
				original.download_url &&
				isTrustedVideoUrl(original.download_url, hostUrl)
			) {
				return {
					url: original.download_url,
					size: original.original_file_length ?? icd.original_file_length ?? 0,
				};
			}
		}
	} catch {
		// Try the playback MP4 when the original is unavailable.
	}

	const url = viewUrl ? await resolvePlaybackMp4Url(viewUrl, hostUrl) : null;
	/* shortcut: playback size is unknown during listing, probe it when sync must skip unchanged videos. */ // eslint-disable-line capitalized-comments
	return url ? {url, size: 0} : null;
}

function extractAssetId(icd: LearningXItemContentData): string {
	if (icd.thumbnail_url) {
		const thumbMatch = /\/contents\/([\da-fA-F-]+)(?:\.[a-zA-Z\d]+)?/.exec(
			icd.thumbnail_url,
		);
		if (thumbMatch) return thumbMatch[1]!;
	}

	return icd._id ?? icd.content_id ?? '';
}

async function buildLearningXFile(
	item: LearningXModuleItem,
	moduleId: number,
	origin: string,
): Promise<CanvasFile | null> {
	const icd = item.content_data?.item_content_data;
	if (!icd) return null;

	const contentType = icd.content_type?.toLowerCase();
	const isVideo = ['mp4', 'movie', 'everlec', 'screenlecture'].includes(
		contentType ?? '',
	);
	if (contentType !== 'pdf' && contentType !== 'file' && !isVideo) {
		return null;
	}

	const assetId = extractAssetId(icd);
	const video = isVideo && assetId ? await resolveVideo(icd, assetId) : null;
	const downloadUrl = isVideo
		? video?.url
		: assetId
		? await resolveAssetDownloadUrl(icd, assetId)
		: icd.view_url;
	if (!downloadUrl) return null;

	const originalName = sanitizeFolderName(icd.file_name ?? item.title);
	const fileName =
		isVideo && !originalName.toLowerCase().endsWith('.mp4')
			? `${originalName}.mp4`
			: originalName;
	const size =
		video?.size ?? icd.total_file_size ?? icd.original_file_length ?? 0;
	const updatedAt =
		icd.updated_at ?? icd.last_updated_date ?? new Date().toISOString();
	const createdAt =
		icd.created_at ?? icd.registered_date ?? new Date().toISOString();

	return {
		id: Number(item.content_id) || Math.floor(Math.random() * 1_000_000),
		display_name: fileName,
		filename: fileName,
		url: downloadUrl,
		size,
		'content-type':
			contentType === 'pdf'
				? 'application/pdf'
				: isVideo
				? 'video/mp4'
				: 'application/octet-stream',
		updated_at: updatedAt,
		created_at: createdAt,
		folder_id: -moduleId,
		download_headers: {
			Referer: `${origin}/`,
		},
	};
}

export async function listLearningXFilesAndFolders(
	client: CanvasClient,
	courseId: number,
): Promise<{
	files: CanvasFile[];
	folders: Folder[];
	unavailableVideoCount: number;
}> {
	const origin = getCanvasOrigin(client);
	const xnToken = await getLearningXToken(client, courseId);
	if (!xnToken) {
		return {files: [], folders: [], unavailableVideoCount: 0};
	}

	let modulesData: LearningXModule[] = [];
	try {
		const modulesRes = await fetch(
			`${origin}/learningx/api/v1/courses/${courseId}/modules?include_detail=true`,
			{
				headers: {
					Authorization: `Bearer ${xnToken}`,
					Accept: 'application/json',
				},
			},
		);
		if (!modulesRes.ok)
			return {files: [], folders: [], unavailableVideoCount: 0};

		modulesData = (await modulesRes.json()) as LearningXModule[];
	} catch {
		return {files: [], folders: [], unavailableVideoCount: 0};
	}

	const files: CanvasFile[] = [];
	const folders: Folder[] = [];
	let unavailableVideoCount = 0;

	for (const m of modulesData) {
		folders.push({
			id: -m.module_id,
			name: sanitizeFolderName(m.title),
			full_name: sanitizeFolderName(m.title),
			parent_folder_id: null,
			files_count: 0,
			folders_count: 0,
			updated_at: new Date().toISOString(),
		});

		for (const item of m.module_items ?? []) {
			const content = item.content_data?.item_content_data;
			if (
				['mp4', 'movie', 'everlec', 'screenlecture'].includes(
					content?.content_type?.toLowerCase() ?? '',
				) &&
				(content?.content_id === 'not_open' ||
					item.content_data?.opened === false)
			) {
				unavailableVideoCount++;
				continue;
			}

			const file = await buildLearningXFile(item, m.module_id, origin);
			if (file) {
				files.push(file);
				folders[folders.length - 1]!.files_count++;
			}
		}
	}

	return {files, folders, unavailableVideoCount};
}
