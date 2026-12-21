# Vector News — News Agency Backend

The backend services for Vector News, a digital news agency delivering timely, accurate stories from around the world. This repository contains the API and server side of the Vector News platform.

**Brand:** Vector News — no "RealX" branding anywhere.

---

## Overview

Vector News backend is an Express 5 (ESM) application running on port 5000. It uses **PostgreSQL (Neon)** as the primary database via `node:pg`, **Better Auth** for authentication, **BullMQ + Redis** for background media processing, and **AWS S3 / Cloudflare R2** for file storage.

---

## Post-Centric API

The platform is post-centric: every news story is a "post" (stored in the `quotes` table) with rich editorial fields. All post routes are admin-only and mounted under `/api/admin/posts`.

### Post Endpoints

| Method | Endpoint | Description |
| --- | --- | --- |
| `GET` | `/api/admin/posts` | List posts with pagination, search, status/category/speaker/tag filters |
| `POST` | `/api/admin/posts` | Create a new post (draft by default) |
| `GET` | `/api/admin/posts/:id` | Get a single post by ID |
| `PATCH` | `/api/admin/posts/:id` | Update a post (partial updates supported) |
| `POST` | `/api/admin/posts/:id/publish` | Publish a draft post; validates required fields |
| `POST` | `/api/admin/posts/:id/retract` | Retract a published post |
| `DELETE` | `/api/admin/posts/:id` | Delete a draft post only |
| `POST` | `/api/admin/posts/:id/corrections` | Add a correction note to a post |

### Image Upload Endpoints

| Method | Endpoint | Description |
| --- | --- | --- |
| `POST` | `/api/admin/images/context` | Upload a context image (JPEG/PNG/WebP, max 8MB) |
| `POST` | `/api/admin/images/card` | Upload a card image (JPEG/PNG/WebP, max 8MB) |

### Speaker Endpoints

| Method | Endpoint | Description |
| --- | --- | --- |
| `GET` | `/api/admin/speakers` | List speakers |
| `POST` | `/api/admin/speakers` | Create a speaker |
| `GET` | `/api/admin/speakers/:id/photos` | List speaker photos |
| `POST` | `/api/admin/speakers/:id/photos` | Upload a speaker photo |

### Post Data Model (PostgreSQL `quotes` table)

| Field | Type | Description |
| --- | --- | --- |
| `id` | UUID | Primary key |
| `slug` | text | URL-friendly slug |
| `headline` | text | Post headline |
| `quote_original` | text | Original quote / body text |
| `quote_translated` | text | Translated quote |
| `original_lang` | text | Language code (e.g., `bn`) |
| `context` | text | Context / background |
| `speaker_id` | UUID | FK to `speakers` |
| `speaker_role` | text | Speaker's role/title |
| `category_id` | text | Category reference |
| `speaker_photo_id` | UUID | FK to `images` (speaker photo) |
| `context_image_id` | UUID | FK to `images` (context photo) |
| `card_image_id` | UUID | FK to `images` (card/thumbnail photo) |
| `context_caption` | text | Caption for context image |
| `said_at` | timestamp | When the statement was made |
| `said_where` | text | Where the statement was made |
| `source_url` | text | Original source URL |
| `source_type` | text | `video` \| `audio` \| `statement` \| `social_post` \| `interview` \| `other_outlet` |
| `archive_url` | text | Archive URL |
| `verification` | text | `verified` \| `reported` \| `fake` |
| `checked_by` | text | Who verified it |
| `status` | text | `draft` \| `published` \| `retracted` |
| `is_lead` | boolean | Whether this is the lead story |
| `published_at` | timestamp | Publication timestamp |

---

## Technology Stack

* Express 5 (ESM)
* PostgreSQL (Neon) via `node:pg`
* Better Auth ^1.6.23
* BullMQ + Redis
* FFmpeg (fluent-ffmpeg)
* AWS S3 / Cloudflare R2 (`@aws-sdk/client-s3`)
* Sharp (image validation)
* Stripe (billing)
* Resend (email)

---

## Running Locally

```sh
cd vector-b
pnpm dev          # node --watch src/server.js (port 5000)
pnpm worker       # node src/workers/transcodeWorker.js
```
