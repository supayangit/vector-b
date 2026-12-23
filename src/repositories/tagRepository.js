import { getPool, withTransaction } from '../config/pg.js'
import { generateId } from '../utils/id.js'
import { db, idString, mapDbError, pageOptions, requiredText } from './contentRepositoryUtils.js'

const tagSelect=`SELECT t.id AS "_id",t.name,t.slug,t.usage_count AS "usageCount",t.is_active AS "isActive",t.created_at AS "createdAt",t.updated_at AS "updatedAt",
  COALESCE((SELECT jsonb_agg(jsonb_build_object('_id',c.id,'name',c.name,'slug',c.slug) ORDER BY ct.position,c.id) FROM category_tags ct JOIN categories c ON c.id=ct.category_id WHERE ct.tag_id=t.id),'[]'::jsonb) AS "categoryIds"
  FROM tags t`
const serialize=(r)=>r&&({_id:String(r._id),name:r.name,slug:r.slug,categoryIds:r.categoryIds||[],usageCount:r.usageCount,postCount:r.postCount==null?undefined:Number(r.postCount),isActive:r.isActive,createdAt:r.createdAt,updatedAt:r.updatedAt})
const normalizeSlug=(value)=>requiredText(value,'slug').toLowerCase()

export const createTag=async(data,executor)=>mapDbError(async()=>{
  if(!executor&&Array.isArray(data.categoryIds))return withTransaction((client)=>createTag(data,client))
  const id=data.id? idString(data.id):generateId();const name=requiredText(data.name,'name');const slug=normalizeSlug(data.slug)
  const {rows}=await db(executor).query('INSERT INTO tags(id,name,slug,is_active) VALUES($1,$2,$3,$4) RETURNING id',[id,name,slug,data.isActive??true])
  if(Array.isArray(data.categoryIds))await replaceTagCategories(id,data.categoryIds,executor)
  const result=await db(executor).query(`${tagSelect} WHERE t.id=$1`,[rows[0].id]);return serialize(result.rows[0])
})
export const getTagById=async(id,executor)=>{const {rows}=await db(executor).query(`${tagSelect} WHERE t.id=$1 LIMIT 1`,[idString(id)]);return serialize(rows[0])}
export const getTagBySlug=async(value,executor)=>{const {rows}=await db(executor).query(`${tagSelect} WHERE t.slug=$1 LIMIT 1`,[normalizeSlug(value)]);return serialize(rows[0])}
export const listTags=async({activeOnly=false,page=1,limit=100,skip,order='name'}={},executor)=>{
  const p=pageOptions({page,limit,skip},500);const sort=order==='usage'?'t.usage_count DESC,t.name ASC,t.id ASC':'t.name ASC,t.id ASC'
  const {rows}=await db(executor).query(`${tagSelect}${activeOnly?' WHERE t.is_active=true':''} ORDER BY ${sort} LIMIT $1 OFFSET $2`,[p.limit,p.skip]);return rows.map(serialize)
}
export const countTags=async({activeOnly=false}={},executor)=>{const {rows}=await db(executor).query(`SELECT count(*)::int AS count FROM tags${activeOnly?' WHERE is_active=true':''}`);return rows[0].count}
export const listAdminTags=async({page=1,limit=15,search='',status='',sort=''}={},executor)=>{
  const p=pageOptions({page,limit},100),values=[],where=[]
  if(String(search).trim()){values.push(`%${String(search).trim().replace(/[\\%_]/g,'\\$&')}%`);where.push(`(t.name ILIKE $${values.length} ESCAPE '\\' OR t.slug ILIKE $${values.length} ESCAPE '\\')`)}
  if(String(status).toLowerCase()==='active')where.push('t.is_active=true');else if(String(status).toLowerCase()==='inactive')where.push('t.is_active=false')
  const postsCountSql='(SELECT count(DISTINCT q.id) FROM quote_tags qt JOIN quotes q ON q.id=qt.quote_id WHERE qt.tag_id=t.id)'
  const sortSql={name_asc:'t.name ASC,t.id ASC',name_desc:'t.name DESC,t.id DESC',posts_asc:`${postsCountSql} ASC,t.id ASC`,posts_desc:`${postsCountSql} DESC,t.id DESC`,videos_asc:`${postsCountSql} ASC,t.id ASC`,videos_desc:`${postsCountSql} DESC,t.id DESC`}[sort]||'t.created_at DESC,t.id DESC'
  const clause=where.length?` WHERE ${where.join(' AND ')}`:''
  const total=await db(executor).query(`SELECT count(*)::int AS count FROM tags t${clause}`,values)
  const adminSelect=tagSelect.replace('FROM tags t',`,${postsCountSql}::int AS "postCount" FROM tags t`)
  const {rows}=await db(executor).query(`${adminSelect}${clause} ORDER BY ${sortSql} LIMIT $${values.length+1} OFFSET $${values.length+2}`,[...values,p.limit,p.skip])
  return {tags:rows.map(serialize),total:total.rows[0].count,page:p.page,limit:p.limit}
}
export const updateTag=async(id,fields,executor)=>mapDbError(async()=>{
  if(!executor&&Array.isArray(fields?.categoryIds))return withTransaction((client)=>updateTag(id,fields,client))
  const allowed={name:'name',slug:'slug',isActive:'is_active'}
  const entries=Object.entries(fields||{}).filter(([key,value])=>allowed[key]&&value!==undefined).map(([key,value])=>[key,key==='name'?requiredText(value,'name'):key==='slug'?normalizeSlug(value):value])
  if(entries.length)await db(executor).query(`UPDATE tags SET ${entries.map(([key],i)=>`${allowed[key]}=$${i+2}`).join(',')},updated_at=now() WHERE id=$1`,[idString(id),...entries.map(([,v])=>v)])
  if(Array.isArray(fields?.categoryIds))await replaceTagCategories(id,fields.categoryIds,executor)
  return getTagById(id,executor)
})
export const deleteTag=async(id,executor)=>mapDbError(async()=>{const tag=await getTagById(id,executor);if(!tag)return null;await db(executor).query('DELETE FROM tags WHERE id=$1',[idString(id)]);return tag})
export const replaceTagCategories=async(tagId,categoryIds,executor)=>{
  if(!executor)return withTransaction((client)=>replaceTagCategories(tagId,categoryIds,client))
  return mapDbError(async()=>{
    const ids=[...new Set((categoryIds||[]).filter(Boolean).map(String))]
    await db(executor).query('SELECT id FROM tags WHERE id=$1 FOR UPDATE',[idString(tagId)])
    if(ids.length)await db(executor).query('SELECT id FROM categories WHERE id=ANY($1::text[]) ORDER BY id FOR UPDATE',[ids])
    await db(executor).query('DELETE FROM category_tags WHERE tag_id=$1',[idString(tagId)])
    // position belongs to a category's ordered tag list in the current schema.
    // Tag.categoryIds is membership only, so append each reverse link without
    // disturbing the category's existing tag order.
    for(const categoryId of ids) {
      const {rows}=await db(executor).query('SELECT COALESCE(max(position)+1,0)::int AS position FROM category_tags WHERE category_id=$1',[categoryId])
      await db(executor).query('INSERT INTO category_tags(category_id,tag_id,position) VALUES($1,$2,$3)',[categoryId,idString(tagId),rows[0].position])
    }
    return ids
  })
}
export const adjustTagUsageCount=async(id,delta,executor)=>{
  const value=Number(delta);if(!Number.isSafeInteger(value))throw Object.assign(new Error('usage delta must be an integer'),{statusCode:400,name:'ValidationError'})
  const {rows}=await db(executor).query('UPDATE tags SET usage_count=GREATEST(0,usage_count+$2),updated_at=now() WHERE id=$1 RETURNING usage_count',[idString(id),value]);return rows[0]?.usage_count??null
}
