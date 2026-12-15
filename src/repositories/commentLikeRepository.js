import { getPool, withTransaction } from '../config/pg.js'
import { generateId } from '../utils/id.js'
import { db, idString, mapDbError } from './contentRepositoryUtils.js'

const cols=`id AS "_id",comment_id AS "commentId",user_id AS "userId",liked,created_at AS "createdAt"`
const serialize=(r)=>r&&({...r,_id:String(r._id),commentId:String(r.commentId),userId:String(r.userId)})

export const findCommentLike=async(commentId,userId,executor)=>{const {rows}=await db(executor).query(`SELECT ${cols} FROM comment_likes WHERE comment_id=$1 AND user_id=$2 LIMIT 1`,[idString(commentId,'commentId'),idString(userId,'userId')]);return serialize(rows[0])}
export const listLikedCommentIds=async({userId,commentIds}={},executor)=>{
  const ids=[...new Set((commentIds||[]).filter(Boolean).map(String))];if(!ids.length)return []
  const {rows}=await db(executor).query('SELECT comment_id AS "commentId" FROM comment_likes WHERE user_id=$1 AND comment_id=ANY($2::text[]) AND liked IS DISTINCT FROM false ORDER BY comment_id',[idString(userId,'userId'),ids]);return rows.map((r)=>String(r.commentId))
}
export const setCommentLike=async({commentId,userId,liked=true}={},executor)=>{
  if(!executor)return withTransaction((client)=>setCommentLike({commentId,userId,liked},client))
  return mapDbError(async()=>{
    const values=[idString(commentId,'commentId'),idString(userId,'userId'),Boolean(liked)]
    const {rows}=liked
      ? await db(executor).query(`INSERT INTO comment_likes(id,comment_id,user_id,liked) VALUES($4,$1,$2,$3)
          ON CONFLICT(comment_id,user_id) DO UPDATE SET liked=EXCLUDED.liked
          WHERE comment_likes.liked IS DISTINCT FROM EXCLUDED.liked
          RETURNING ${cols}`,[...values.slice(0,2),true,generateId()])
      : await db(executor).query(`UPDATE comment_likes SET liked=false WHERE comment_id=$1 AND user_id=$2 AND liked IS DISTINCT FROM false RETURNING ${cols}`,[values[0],values[1]])
    const changed=rows.length>0
    if(changed)await db(executor).query('UPDATE comments SET likes=GREATEST(0,likes+$2),updated_at=now() WHERE id=$1',[values[0],liked?1:-1])
    const like=changed?serialize(rows[0]):await findCommentLike(values[0],values[1],executor)
    const comment=await db(executor).query('SELECT likes FROM comments WHERE id=$1',[values[0]])
    return {like,changed,likes:comment.rows[0]?.likes??null}
  })
}
export const createCommentLike=async({id,commentId,userId,liked=true}={},executor)=>mapDbError(async()=>{
  const {rows}=await db(executor).query(`INSERT INTO comment_likes(id,comment_id,user_id,liked) VALUES($1,$2,$3,$4) RETURNING ${cols}`,[id?idString(id):generateId(),idString(commentId,'commentId'),idString(userId,'userId'),Boolean(liked)])
  return serialize(rows[0])
})
export const deleteCommentLikesForComments=async(commentIds,executor)=>{
  const ids=[...new Set((commentIds||[]).filter(Boolean).map(String))];if(!ids.length)return 0
  const {rowCount}=await db(executor).query('DELETE FROM comment_likes WHERE comment_id=ANY($1::text[])',[ids]);return rowCount
}
