import {FieldValue, type Firestore} from "firebase-admin/firestore";

// Keep the first timestamp stable even if form and page events arrive out of order.
export async function recordVisit(db:Firestore,visit:{id:string;channel:string},fields:Record<string,unknown>){
  const ref=db.collection("landingVisits").doc(visit.id);
  await db.runTransaction(async tx=>{
    const existing=await tx.get(ref);
    const stamp=FieldValue.serverTimestamp();
    tx.set(ref,{...(!existing.exists?{first:stamp,channel:visit.channel}:{}),last:stamp,...fields},{merge:true});
  });
}
