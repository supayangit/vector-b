import { getPool, withTransaction } from '../config/pg.js'
import { generateId } from '../utils/id.js'
import { db, idString, mapDbError, pageOptions, requiredText } from './contentRepositoryUtils.js'

const serialize = (r) => r && ({ _id:String(r._id), name:r.name, slug:r.slug, thumbnailUrl:r.thumbnailUrl, thumbnailSource:r.thumbnailSource, thumbnailKey:r.thumbnailKey, thumbnailVideoId:r.thumbnailVideoId == null ? null : String(r.thumbnailVideoId), tagIds:r.tagIds || [], usageCount:r.usageCount, postCount:r.postCount == null ? undefined : Number(r.postCount), isActive:r.isActive, priorityIndex:r.priorityIndex, isSticky:r.isSticky, createdAt:r.createdAt, updatedAt:r.updatedAt })
const categorySelect = `SELECT c.id AS "_id",c.name,c.slug,c.thumbnail_url AS "thumbnailUrl",c.thumbnail_source AS "thumbnailSource",c.thumbnail_key AS "thumbnailKey",c.thumbnail_video_id AS "thumbnailVideoId",c.usage_count AS "usageCount",c.is_active AS "isActive",c.priority_index AS "priorityIndex",c.is_sticky AS "isSticky",c.created_at AS "createdAt",c.updated_at AS "updatedAt",
  COALESCE((SELECT jsonb_agg(jsonb_build_object('_id',t.id,'name',t.name,'slug',t.slug,'usageCount',t.usage_count,'isActive',t.is_active,'createdAt',t.created_at,'updatedAt',t.updated_at) ORDER BY ct.position,t.id) FROM category_tags ct JOIN tags t ON t.id=ct.tag_id WHERE ct.category_id=c.id),'[]'::jsonb) AS "tagIds"
  FROM categories c`
const slug = (v) => requiredText(v,'slug').toLowerCase()
const categoryFields = { name:'name',slug:'slug',thumbnailUrl:'thumbnail_url',thumbnailSource:'thumbnail_source',thumbnailKey:'thumbnail_key',thumbnailVideoId:'thumbnail_video_id',isActive:'is_active',priorityIndex:'priority_index',isSticky:'is_sticky' }

export const createCategory = async (data, executor) => mapDbError(async () => {
  if (!executor && Array.isArray(data.tagIds)) return withTransaction((client) => createCategory(data, client))
  const id=data.id? idString(data.id):generateId()
  const name=requiredText(data.name,'name');const normalizedSlug=slug(data.slug)
  const thumbnailSource=data.thumbnailSource??''
  if(!['','upload','video'].includes(thumbnailSource))throw Object.assign(new Error('Invalid thumbnailSource'),{statusCode:400,name:'ValidationError'})
  const {rows}=await db(executor).query(`INSERT INTO categories(id,name,slug,thumbnail_url,thumbnail_source,thumbnail_key,thumbnail_video_id,is_active,priority_index,is_sticky)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,[id,name,normalizedSlug,data.thumbnailUrl?.trim?.()||'',thumbnailSource,data.thumbnailKey?.trim?.()||'',data.thumbnailVideoId?String(data.thumbnailVideoId):null,data.isActive??true,data.priorityIndex??0,data.isSticky??false])
  if(Array.isArray(data.tagIds))await replaceCategoryTags(id,data.tagIds,executor)
  const result=await db(executor).query(`${categorySelect} WHERE c.id=$1`,[rows[0].id]);return serialize(result.rows[0])
})
export const getCategoryById = async (id, executor) => {const {rows}=await db(executor).query(`${categorySelect} WHERE c.id=$1 LIMIT 1`,[idString(id)]);return serialize(rows[0])}
export const listCategoriesByIds = async (ids, { activeOnly=false }={}, executor) => {
  const unique=[...new Set((ids||[]).filter(Boolean).map(String))];if(!unique.length)return []
  const {rows}=await db(executor).query(`${categorySelect} WHERE c.id=ANY($1::text[])${activeOnly?' AND c.is_active=true':''} ORDER BY array_position($1::text[],c.id),c.id`,[unique]);return rows.map(serialize)
}
export const getCategoryBySlug = async (value, executor) => {const {rows}=await db(executor).query(`${categorySelect} WHERE c.slug=$1 LIMIT 1`,[slug(value)]);return serialize(rows[0])}
export const listCategories = async ({ activeOnly=false, order='rail', page=1, limit=100, skip }={},executor) => {
  const p=pageOptions({page,limit,skip},500);const orderSql=order==='name'?'c.name ASC,c.id ASC':order==='created'?'c.created_at DESC,c.id DESC':'c.is_sticky DESC,c.priority_index DESC,c.usage_count DESC,c.id ASC'
  const where=activeOnly?'WHERE c.is_active=true':''
  const {rows}=await db(executor).query(`${categorySelect} ${where} ORDER BY ${orderSql} LIMIT $1 OFFSET $2`,[p.limit,p.skip]);return rows.map(serialize)
}
export const countCategories = async ({activeOnly=false}={},executor) => {const {rows}=await db(executor).query(`SELECT count(*)::int AS count FROM categories${activeOnly?' WHERE is_active=true':''}`);return rows[0].count}
export const listAdminCategories = async ({page=1,limit=15,search='',status='',sort=''}={},executor)=>{
  const p=pageOptions({page,limit},100),values=[],where=[]
  if(String(search).trim()){values.push(`%${String(search).trim().replace(/[\\%_]/g,'\\$&')}%`);where.push(`(c.name ILIKE $${values.length} ESCAPE '\\' OR c.slug ILIKE $${values.length} ESCAPE '\\')`)}
  if(String(status).toLowerCase()==='active')where.push('c.is_active=true');else if(String(status).toLowerCase()==='inactive')where.push('c.is_active=false')
  const postsCountSql='(SELECT count(*) FROM quotes q WHERE q.category_id=c.id)'
  const sortSql={name_asc:'c.name ASC,c.id ASC',name_desc:'c.name DESC,c.id DESC',posts_asc:`${postsCountSql} ASC,c.id ASC`,posts_desc:`${postsCountSql} DESC,c.id DESC`,videos_asc:`${postsCountSql} ASC,c.id ASC`,videos_desc:`${postsCountSql} DESC,c.id DESC`}[sort]||'c.created_at DESC,c.id DESC'
  const clause=where.length?` WHERE ${where.join(' AND ')}`:''
  const total=await db(executor).query(`SELECT count(*)::int AS count FROM categories c${clause}`,values)
  const adminSelect=categorySelect.replace('FROM categories c',`,${postsCountSql}::int AS "postCount" FROM categories c`)
  const {rows}=await db(executor).query(`${adminSelect}${clause} ORDER BY ${sortSql} LIMIT $${values.length+1} OFFSET $${values.length+2}`,[...values,p.limit,p.skip])
  return {categories:rows.map(serialize),total:total.rows[0].count,page:p.page,limit:p.limit}
}
export const updateCategory = async (id,fields,executor) => mapDbError(async()=>{
  if(!executor&&Array.isArray(fields?.tagIds))return withTransaction((client)=>updateCategory(id,fields,client))
  const entries=Object.entries(fields||{}).filter(([key,value])=>categoryFields[key]&&value!==undefined).map(([key,value])=>[key,key==='name'?requiredText(value,'name'):key==='slug'?slug(value):value])
  const tags=fields?.tagIds
  const assignments=entries.map(([key],i)=>`${categoryFields[key]}=$${i+2}`)
  if(entries.length)await db(executor).query(`UPDATE categories SET ${assignments.join(',')},updated_at=now() WHERE id=$1`,[idString(id),...entries.map(([,v])=>v)])
  if(Array.isArray(tags))await replaceCategoryTags(id,tags,executor)
  return getCategoryById(id,executor)
})
export const deleteCategory = async (id,executor) => mapDbError(async()=>{
  if(!executor)return withTransaction((client)=>deleteCategory(id,client))
  const normalizedId=idString(id)
  const locked=await db(executor).query('SELECT id FROM categories WHERE id=$1 FOR UPDATE',[normalizedId])
  if(!locked.rows[0])return null
  const category=await getCategoryById(normalizedId,executor)
  await db(executor).query('UPDATE quotes SET category_id=NULL,updated_at=now() WHERE category_id=$1',[normalizedId])
  await db(executor).query('DELETE FROM categories WHERE id=$1',[normalizedId])
  return category
})
export const replaceCategoryTags = async (categoryId,tagIds,executor) => {
  if(!executor)return withTransaction((client)=>replaceCategoryTags(categoryId,tagIds,client))
  return mapDbError(async()=>{
    const ids=[...new Set((tagIds||[]).filter(Boolean).map(String))]
    await db(executor).query('SELECT id FROM categories WHERE id=$1 FOR UPDATE',[idString(categoryId)])
    await db(executor).query('DELETE FROM category_tags WHERE category_id=$1',[idString(categoryId)])
    for(let position=0;position<ids.length;position++)await db(executor).query('INSERT INTO category_tags(category_id,tag_id,position) VALUES($1,$2,$3)',[idString(categoryId),ids[position],position])
    return ids
  })
}
export const adjustCategoryUsageCount = async (id,delta,executor) => {
  const value=Number(delta);if(!Number.isSafeInteger(value))throw Object.assign(new Error('usage delta must be an integer'),{statusCode:400,name:'ValidationError'})
  const {rows}=await db(executor).query('UPDATE categories SET usage_count=GREATEST(0,usage_count+$2),updated_at=now() WHERE id=$1 RETURNING usage_count',[idString(id),value]);return rows[0]?.usage_count??null
}
