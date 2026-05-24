const path = require('path')
require('dotenv').config({ path: path.join(__dirname, '.env') })

const http = require('http')
const https = require('https')
const crypto = require('crypto')
const { URL } = require('url')
const Redis = require('ioredis')
const { MongoClient } = require('mongodb')

// ==================== Config ====================
const PORT = Number(process.env.PROXY_PORT || 5000)

const DEFAULT_ROUTING_URL = process.env.DEFAULT_ROUTING_URL
if (!DEFAULT_ROUTING_URL) {
    console.error('[proxy] DEFAULT_ROUTING_URL env var is required')
    process.exit(1)
}

const REDIS_OPTIONS = {
    host: process.env.REDIS_HOST || '127.0.0.1',
    port: Number(process.env.REDIS_PORT || 6379),
    ...(process.env.REDIS_PASSWORD ? { password: process.env.REDIS_PASSWORD } : {}),
}

const REDIS_ROUTING_KEY = `anantai-${process.env.REDIS_PRI_FIX || 'local'}-routing:all`

const MONGO_URI = process.env.MONGO_URI || 'mongodb://localhost:27017/annantai'
const MONGO_ROUTING_COLLECTION = process.env.MONGO_ROUTING_COLLECTION || 'webhook_routings'

// ==================== Runtime ====================
const redis = new Redis(REDIS_OPTIONS)

const mongoClient = new MongoClient(MONGO_URI)
let mongoDb = null

async function initMongo() {
    await mongoClient.connect()
    mongoDb = mongoClient.db()
    console.log(`[proxy] [boot] mongo connected (db=${mongoDb.databaseName})`)
}

// In-memory cache of all routing entries, hydrated from Redis on boot.
let memoryRouting = []

function readBody(req) {
    return new Promise((resolve, reject) => {
        const chunks = []
        req.on('data', (c) => chunks.push(c))
        req.on('end', () => resolve(Buffer.concat(chunks)))
        req.on('error', reject)
    })
}

function verifySignature(appSecret, signatureHeader, rawBody) {
    if (!appSecret || !signatureHeader) return false
    const expected =
        'sha256=' + crypto.createHmac('sha256', appSecret).update(rawBody).digest('hex')

    try {
        return crypto.timingSafeEqual(Buffer.from(signatureHeader), Buffer.from(expected))
    } catch {
        return false
    }
}

async function getALLRoutingFromRedis() {
    try {
        console.log(`[proxy] [step] fetching redis key: ${REDIS_ROUTING_KEY} (status=${redis.status})`)
        const raw = await redis.get(REDIS_ROUTING_KEY)
        console.log(`[proxy] [step] redis raw length: ${raw ? raw.length : 0}`)
        return JSONparseSafe(raw)
    } catch (err) {
        console.error('[proxy] redis get failed:', err.message)
        return null
    }
}

async function getALLRoutingFromMongo() {
    try {
        if (!mongoDb) {
            console.warn('[proxy] mongo not initialized -> skipping mongo fallback')
            return null
        }
        const docs = await mongoDb
            .collection(MONGO_ROUTING_COLLECTION)
            .find({ isActive: true, isDelete: false })
            .project({ _id: 0, mobileNumber: 1, appSecret: 1, routingUrl: 1 })
            .toArray()
        console.log(`[proxy] [step] mongo returned ${docs.length} routing entries`)
        return docs
    } catch (err) {
        console.error('[proxy] mongo get failed:', err.message)
        return null
    }
}

async function loadRoutingIntoMemory() {
    let parsed = await getALLRoutingFromRedis()
    if (!Array.isArray(parsed) || parsed.length === 0) {
        console.log('[proxy] [boot] redis routing empty/null -> falling back to mongo')
        parsed = await getALLRoutingFromMongo()
    }
    if (Array.isArray(parsed) && parsed.length > 0) {
        memoryRouting = parsed
        console.log(`[proxy] [boot] routing hydrated: ${memoryRouting.length} entries`)
    } else {
        memoryRouting = []
        console.log('[proxy] [boot] no routing from redis or mongo -> memory initialized empty')
    }
    return memoryRouting
}

function JSONparseSafe(raw) {
    try {
        return JSON.parse(raw)
    } catch (err) {
        console.error('[proxy] JSON parse failed:', err.message)
        return raw
    }
}

function getRoutingFromRedis(parsed, mobileNumber) {
    try {
        if (!Array.isArray(parsed) || parsed.length === 0) return null
        const match = parsed.find(
            (e) => e?.mobileNumber === mobileNumber && e?.appSecret && e?.routingUrl,
        )
        return match || null
    } catch (err) {
        console.error('[proxy] redis get failed:', err.message)
        return null
    }
}

async function resolveRouting(mobileNumber) {
    console.log(`[proxy] [step] resolving routing for phone_number_id=${mobileNumber}`)

    // 1) Memory first.
    let match = getRoutingFromRedis(memoryRouting, mobileNumber)
    if (match) {
        console.log(`[proxy] [step] routing matched in memory -> ${match.routingUrl}`)
        return match
    }
    console.log(`[proxy] [step] memory miss (entries=${memoryRouting.length}) -> refreshing from redis`)

    // 2) Redis fallback: refresh memory, retry lookup.
    await loadRoutingIntoMemory()
    match = getRoutingFromRedis(memoryRouting, mobileNumber)
    if (match) {
        console.log(`[proxy] [step] routing matched after redis refresh -> ${match.routingUrl}`)
        return match
    }

    // 3) Nothing anywhere. If the whole cache is empty, treat as first-boot and use default.
    if (!memoryRouting.length) {
        console.log('[proxy] [step] no routing anywhere -> falling back to DEFAULT_ROUTING_URL (skipVerify)')
        return { routingUrl: DEFAULT_ROUTING_URL, skipVerify: true }
    }
    throw new Error(`No routing found for phone_number_id ${mobileNumber}`)
}

function forward(targetUrl, headers, body) {
    return new Promise((resolve, reject) => {
        const url = new URL(targetUrl)
        const client = url.protocol === 'https:' ? https : http
        const forwardedHeaders = { ...headers }
        delete forwardedHeaders.host
        delete forwardedHeaders['content-length']
        forwardedHeaders['content-length'] = Buffer.byteLength(body)

        const req = client.request(
            {
                method: 'POST',
                hostname: url.hostname,
                port: url.port || (url.protocol === 'https:' ? 443 : 80),
                path: url.pathname + url.search,
                headers: forwardedHeaders,
            },
            (res) => {
                const chunks = []
                res.on('data', (c) => chunks.push(c))
                res.on('end', () =>
                    resolve({
                        statusCode: res.statusCode || 502,
                        headers: res.headers,
                        body: Buffer.concat(chunks),
                    }),
                )
            },
        )
        req.on('error', reject)
        req.write(body)
        req.end()
    })
}

// ==================== SERVER ====================
const server = http.createServer(async (req, res) => {
    const reqId = crypto.randomBytes(4).toString('hex')


    // ==================== HANDLE GET (Webhook Verify) ====================
    if (req.method === 'GET' && req.url.startsWith('/proxy/webhook')) {
        const urlObj = new URL(req.url, `http://${req.headers.host}`)

        const challenge = urlObj.searchParams.get('hub.challenge')
        const token = urlObj.searchParams.get('hub.verify_token')

        console.log(`[${reqId}] GET Query Params:`, Object.fromEntries(urlObj.searchParams))

        // Optional token validation


        if (challenge) {
            console.log(`[${reqId}] Responding with challenge`)
            res.writeHead(200, { 'content-type': 'text/plain' })
            return res.end(challenge)
        } else {
            res.writeHead(400)
            return res.end('Missing challenge')
        }
    }

    if (req.method !== 'POST' || req.url !== '/proxy/webhook') {
        console.log(`[proxy] [${reqId}] [step] 404 - not a POST /webhook`)
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'Not found' }))
        return
    }

    try {

        console.log('\n================ INCOMING REQUEST ================')
        console.log(`[${reqId}] Method:`, req.method)
        console.log(`[${reqId}] URL:`, req.url)
        const raw = await readBody(req)
        console.log(`[proxy] [${reqId}] [step] body read, bytes=${raw.length}`)

        let payload = {}
        try {
            payload = raw.length ? JSON.parse(raw.toString('utf8')) : {}
            console.log(`[proxy] [${reqId}] [step] JSON parsed OK`)
        } catch (e) {
            console.error(`[proxy] [${reqId}] [step] invalid JSON: ${e.message}`)
            res.writeHead(400, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ error: 'Invalid JSON body' }))
            return
        }

        const phoneNumberId =
            payload?.entry?.[0]?.changes?.[0]?.value?.metadata?.phone_number_id
        console.log(`[proxy] [${reqId}] [step] extracted phone_number_id=${phoneNumberId}`)

        if (!phoneNumberId) {
            console.log(`[proxy] [${reqId}] [step] ignored - no phone_number_id`)
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ status: 'ignored', reason: 'no phone_number_id' }))
            return
        }

        const routing = await resolveRouting(phoneNumberId)
        console.log(
            `[proxy] [${reqId}] [step] routing resolved: url=${routing.routingUrl}, skipVerify=${!!routing.skipVerify}`,
        )

        if (!routing.skipVerify) {
            const signature = req.headers['x-hub-signature-256']
            console.log(
                `[proxy] [${reqId}] [step] validating signature (header ${signature ? 'present' : 'MISSING'})`,
            )
            if (!verifySignature(routing.appSecret, signature, raw)) {
                console.warn(`[proxy] [${reqId}] [step] 401 - invalid signature`)
                res.writeHead(401, { 'content-type': 'application/json' })
                res.end(JSON.stringify({ error: 'Invalid signature' }))
                return
            }
            console.log(`[proxy] [${reqId}] [step] signature verified`)
        } else {
            console.log(`[proxy] [${reqId}] [step] skipping signature verification (default route)`)
        }

        console.log(`[proxy] [${reqId}] [step] forwarding to ${routing.routingUrl}`)
        const upstream = await forward(routing.routingUrl, req.headers, raw)
        console.log(
            `[proxy] [${reqId}] [step] upstream responded status=${upstream.statusCode}, bytes=${upstream.body.length}`,
        )
        res.writeHead(upstream.statusCode, upstream.headers)
        res.end(upstream.body)
        console.log(`[proxy] [${reqId}] [step] response sent to client`)
    } catch (err) {
        console.error(`[proxy] [${reqId}] error:`, err)
        res.writeHead(502, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'Bad gateway', message: err.message }))
    }
})


// ==================== START ====================
async function start() {
    try {
        await initMongo()
    } catch (err) {
        console.error('[proxy] [boot] failed to connect to mongo:', err.message)
        process.exit(1)
    }

    try {
        await loadRoutingIntoMemory()
    } catch (err) {
        console.error('[proxy] [boot] failed to hydrate routing from redis:', err.message)
        process.exit(1)
    }

    if (!memoryRouting.length) {
        console.error('[proxy] [boot] no routing entries found in redis -> aborting startup')
        process.exit(1)
    }

    server.listen(PORT, () => {
        console.log(`\n🚀 Server running on port ${PORT}`)
        console.log(`👉 GET  http://localhost:${PORT}/proxy/webhook`)
        console.log(`👉 POST http://localhost:${PORT}/proxy/webhook`)
        console.log(`[proxy] [boot] in-memory routing entries: ${memoryRouting.length}`)
    })
}

start()