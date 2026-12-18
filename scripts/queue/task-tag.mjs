// Count Unicode code points as the original /u expression did. Never echo
// the whole argument (it may contain control characters or private text).
export function checkTaskTag(tag){
  const chars=[...(tag??'')];
  const index=chars.findIndex(c=>!/^[_\p{L}\p{N}.-]$/u.test(c));
  if(index<0&&chars.length>=1&&chars.length<=48)return;
  const invalid=index<0?'':' Invalid U+'+chars[index].codePointAt(0).toString(16).toUpperCase().padStart(4,'0')+
    ' at position '+(index+1)+'.';
  throw Error('Task tag length '+chars.length+'. Use 1 to 48 Unicode letters, numbers, dots, underscores or hyphens.'+invalid);
}
