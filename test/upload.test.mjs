import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import {
  NotionError,
  contentTypeFor,
  mediaBlockTypeFor,
  notionRequest,
  uploadBytes,
  uploadLocalFile,
} from '../src/notion.ts'

/*
 * Media upload was missing: the connector had read/write tools for text and blocks but no way to send a local file
 * through Notion's File Upload API. These tests pin the create -> send -> (complete) -> attach lifecycle without
 * touching the network.
 */

/** Fake API client that records every call and answers from `handler`. */
function fakeCall(handler) {
  const calls = []
  const call = async (method, path, body) => {
    calls.push({ method, path, body })
    return handler(method, path, body, calls)
  }
  call.calls = calls
  return call
}

/** Upload the fake API accepts as a small single-part file and attaches to a page. */
function uploadHandler({ uploadId = 'up-1', status = 'uploaded', patchStatus = 'ok' } = {}) {
  return (method, path, body) => {
    if (method === 'POST' && path === '/v1/file_uploads') return { id: uploadId, status: 'pending' }
    if (method === 'POST' && path === `/v1/file_uploads/${uploadId}/send`) return { id: uploadId, status }
    if (method === 'PATCH' && path.startsWith('/v1/blocks/')) {
      if (patchStatus === 'fail') throw new NotionError('boom', 400)
      return { results: (body?.children ?? []).map((_, i) => ({ id: `blk-${i + 1}` })) }
    }
    throw new Error(`unexpected ${method} ${path}`)
  }
}

describe('contentTypeFor', () => {
  it('maps common media extensions and falls back to application/octet-stream', () => {
    assert.equal(contentTypeFor('clip.mp4'), 'video/mp4')
    assert.equal(contentTypeFor('picture.JPEG'), 'image/jpeg')
    assert.equal(contentTypeFor('sound.mp3'), 'audio/mpeg')
    assert.equal(contentTypeFor('doc.pdf'), 'application/pdf')
    assert.equal(contentTypeFor('mystery.xyz'), 'application/octet-stream')
  })

  it('keeps an explicit content type', () => {
    assert.equal(contentTypeFor('x.png', 'image/custom'), 'image/custom')
  })
})

describe('mediaBlockTypeFor', () => {
  it('maps image, video, audio and PDF files to their Notion block types', () => {
    assert.equal(mediaBlockTypeFor('image/png', 'a.png'), 'image')
    assert.equal(mediaBlockTypeFor('video/mp4', 'a.mp4'), 'video')
    assert.equal(mediaBlockTypeFor('audio/mpeg', 'a.mp3'), 'audio')
    assert.equal(mediaBlockTypeFor('application/pdf', 'a.pdf'), 'pdf')
    assert.equal(mediaBlockTypeFor('text/plain', 'a.txt'), 'file')
  })

  it('honours an explicit blockType override', () => {
    assert.equal(mediaBlockTypeFor('image/png', 'a.png', 'file'), 'file')
  })

  it('refuses an unknown explicit blockType', () => {
    assert.throws(
      () => mediaBlockTypeFor('image/png', 'a.png', 'embed'),
      (error) => error instanceof NotionError && /blockType/.test(error.message),
    )
  })
})

describe('uploadBytes single-part', () => {
  it('creates an upload, sends the bytes as multipart form data, and returns the uploaded id', async () => {
    const data = new TextEncoder().encode('PNGDATA')
    const call = fakeCall(uploadHandler({ uploadId: 'up-1' }))

    const res = await uploadBytes({ data, filename: 'shot.png', contentType: 'image/png' }, call)

    assert.deepEqual(call.calls.map((c) => `${c.method} ${c.path}`), [
      'POST /v1/file_uploads',
      'POST /v1/file_uploads/up-1/send',
    ])
    assert.deepEqual(call.calls[0].body, {
      mode: 'single_part',
      filename: 'shot.png',
      content_type: 'image/png',
    })

    const form = call.calls[1].body
    assert.ok(form instanceof FormData)
    const file = form.get('file')
    assert.equal(file.name, 'shot.png')
    assert.equal(file.type, 'image/png')
    assert.equal(await file.text(), 'PNGDATA')
    assert.equal(form.get('part_number'), null)

    assert.equal(res.ok, true)
    assert.equal(res.fileUploadId, 'up-1')
    assert.equal(res.status, 'uploaded')
    assert.equal(res.filename, 'shot.png')
    assert.equal(res.contentType, 'image/png')
    assert.equal(res.size, data.length)
    assert.equal(res.attached, null)
  })

  it('infers the content type from the filename extension when none is given', async () => {
    const call = fakeCall(uploadHandler({ uploadId: 'up-2' }))
    const res = await uploadBytes({ data: new Uint8Array([1]), filename: 'Clip.MP4' }, call)
    assert.equal(call.calls[0].body.content_type, 'video/mp4')
    assert.equal(res.contentType, 'video/mp4')
  })
})

describe('uploadBytes multi-part', () => {
  it('sends files above the single-part limit in numbered parts and completes the upload', async () => {
    const data = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
    const call = fakeCall((method, path) => {
      if (method === 'POST' && path === '/v1/file_uploads') return { id: 'up-big', status: 'pending' }
      if (method === 'POST' && path === '/v1/file_uploads/up-big/send') return { id: 'up-big', status: 'pending' }
      if (method === 'POST' && path === '/v1/file_uploads/up-big/complete') return { id: 'up-big', status: 'uploaded' }
      throw new Error(`unexpected ${method} ${path}`)
    })

    const res = await uploadBytes({
      data,
      filename: 'clip.mp4',
      contentType: 'video/mp4',
      limits: { singlePartMaxBytes: 4, partSizeBytes: 4 },
    }, call)

    assert.equal(call.calls[0].body.mode, 'multi_part')
    assert.equal(call.calls[0].body.number_of_parts, 3)
    const sends = call.calls.filter((c) => c.path.endsWith('/send'))
    assert.equal(sends.length, 3)
    const parts = []
    for (const send of sends) {
      const file = send.body.get('file')
      parts.push({
        part: send.body.get('part_number'),
        bytes: Array.from(new Uint8Array(await file.arrayBuffer())),
      })
    }
    assert.deepEqual(parts, [
      { part: '1', bytes: [1, 2, 3, 4] },
      { part: '2', bytes: [5, 6, 7, 8] },
      { part: '3', bytes: [9, 10] },
    ])
    assert.deepEqual(call.calls[call.calls.length - 1], {
      method: 'POST',
      path: '/v1/file_uploads/up-big/complete',
      body: {},
    })
    assert.equal(res.ok, true)
    assert.equal(res.fileUploadId, 'up-big')
    assert.equal(res.status, 'uploaded')
  })

  it('rejects when Notion reports a status other than uploaded', async () => {
    const call = fakeCall(uploadHandler({ uploadId: 'up-3', status: 'failed' }))
    await assert.rejects(
      uploadBytes({ data: new Uint8Array([1]), filename: 'a.png', contentType: 'image/png' }, call),
      (error) => error instanceof NotionError && /failed/.test(error.message),
    )
  })
})

describe('uploadBytes attachment', () => {
  it('appends the upload as an image block with a caption when blockId is given', async () => {
    const call = fakeCall(uploadHandler({ uploadId: 'up-4' }))
    const res = await uploadBytes({
      data: new Uint8Array([1]),
      filename: 'shot.png',
      contentType: 'image/png',
      blockId: 'page-1',
      caption: 'Evidence shot',
    }, call)

    const patch = call.calls.find((c) => c.method === 'PATCH')
    assert.equal(patch.path, '/v1/blocks/page-1/children')
    const block = patch.body.children[0]
    assert.equal(block.object, 'block')
    assert.equal(block.type, 'image')
    assert.equal(block.image.type, 'file_upload')
    assert.deepEqual(block.image.file_upload, { id: 'up-4' })
    assert.deepEqual(block.image.caption, [{ type: 'text', text: { content: 'Evidence shot' } }])
    assert.deepEqual(res.attached, { blockId: 'blk-1', blockType: 'image', targetId: 'page-1' })
  })

  it('uses the matching block type for video, audio, PDF and generic files', async () => {
    const cases = [
      ['clip.mp4', 'video/mp4', 'video'],
      ['sound.mp3', 'audio/mpeg', 'audio'],
      ['doc.pdf', 'application/pdf', 'pdf'],
      ['notes.txt', 'text/plain', 'file'],
    ]
    for (const [filename, contentType, type] of cases) {
      const call = fakeCall(uploadHandler({ uploadId: `up-${type}` }))
      const res = await uploadBytes({
        data: new Uint8Array([1]),
        filename,
        contentType,
        blockId: 'page-1',
      }, call)
      const patch = call.calls.find((c) => c.method === 'PATCH')
      const block = patch.body.children[0]
      assert.equal(block.type, type)
      assert.equal(block[type].type, 'file_upload')
      assert.equal(res.attached.blockType, type)
    }
  })

  it('turns an explicit blockType override into that block type', async () => {
    const call = fakeCall(uploadHandler({ uploadId: 'up-file' }))
    const res = await uploadBytes({
      data: new Uint8Array([1]),
      filename: 'shot.png',
      contentType: 'image/png',
      blockId: 'page-1',
      blockType: 'file',
    }, call)
    const block = call.calls.find((c) => c.method === 'PATCH').body.children[0]
    assert.equal(block.type, 'file')
    assert.equal(res.attached.blockType, 'file')
  })

  it('names the uploaded id and says not to upload again when attaching fails', async () => {
    const call = fakeCall(uploadHandler({ uploadId: 'up-5', patchStatus: 'fail' }))
    await assert.rejects(
      uploadBytes({
        data: new Uint8Array([1]),
        filename: 'shot.png',
        contentType: 'image/png',
        blockId: 'page-1',
      }, call),
      (error) => {
        assert.ok(error instanceof NotionError)
        assert.match(error.message, /up-5/)
        assert.match(error.message, /do not upload/i)
        return true
      },
    )
  })

  it('rejects an archived or trashed target block before uploading any bytes', async () => {
    const call = fakeCall((method, path) => {
      if (method === 'GET' && path === '/v1/blocks/arch-1') return { id: 'arch-1', archived: true }
      throw new Error(`unexpected ${method} ${path}`)
    })
    await assert.rejects(
      uploadBytes({
        data: new Uint8Array([1, 2, 3]),
        filename: 'shot.png',
        contentType: 'image/png',
        blockId: 'arch-1',
      }, call),
      /archived|trash/i,
    )
    assert.equal(call.calls.some((c) => c.path === '/v1/file_uploads'), false, 'must not upload to archived block')
  })
})

describe('uploadLocalFile', () => {
  it('reads a local file and uploads it under its basename', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-notion-upload-'))
    try {
      const path = join(dir, 'shot.png')
      await writeFile(path, Buffer.from('PNGDATA'))
      const call = fakeCall(uploadHandler({ uploadId: 'up-local' }))
      const res = await uploadLocalFile(path, {}, call)
      assert.equal(call.calls[0].body.filename, 'shot.png')
      assert.equal(call.calls[0].body.content_type, 'image/png')
      assert.equal(res.size, 7)
      assert.equal(res.fileUploadId, 'up-local')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('rejects a missing path with a clear error', async () => {
    const call = fakeCall(uploadHandler())
    await assert.rejects(
      uploadLocalFile('/definitely/missing/shot.png', {}, call),
      (error) => error instanceof NotionError && /not found/i.test(error.message),
    )
    assert.equal(call.calls.length, 0)
  })

  it('rejects a directory path', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-notion-upload-'))
    try {
      const call = fakeCall(uploadHandler())
      await assert.rejects(
        uploadLocalFile(dir, {}, call),
        (error) => error instanceof NotionError && /directory/i.test(error.message),
      )
      assert.equal(call.calls.length, 0)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('notionRequest transport', () => {
  it('sends a FormData body without forcing a JSON content type, and keeps JSON headers for JSON bodies', async () => {
    const originalFetch = globalThis.fetch
    const seen = []
    globalThis.fetch = async (url, init) => {
      seen.push({ url, init })
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    try {
      const form = new FormData()
      form.append('file', new Blob(['x'], { type: 'image/png' }), 'x.png')
      const multipart = await notionRequest('secret-token', 'POST', '/v1/file_uploads/id/send', form)
      assert.deepEqual(multipart, { ok: true })
      assert.equal(seen[0].init.method, 'POST')
      assert.equal(seen[0].init.body, form)
      const multipartHeaders = new Headers(seen[0].init.headers)
      assert.equal(multipartHeaders.get('authorization'), 'Bearer secret-token')
      assert.equal(multipartHeaders.get('notion-version'), '2022-06-28')
      assert.equal(multipartHeaders.get('content-type'), null)

      const json = await notionRequest('secret-token', 'POST', '/v1/pages', { a: 1 })
      assert.deepEqual(json, { ok: true })
      const jsonHeaders = new Headers(seen[1].init.headers)
      assert.equal(jsonHeaders.get('content-type'), 'application/json')
      assert.equal(seen[1].init.body, '{"a":1}')
    } finally {
      globalThis.fetch = originalFetch
    }
  })
})
