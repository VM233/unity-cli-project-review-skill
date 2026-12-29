// Eligibility for an in-place disk edit, not permission to call Unity.
// A caller must also rule out direct readers, unsaved objects and generated outputs.
import fs from 'node:fs';
import {createHash} from 'node:crypto';

const source=/\.(cs|shader|hlsl|cginc|compute)$/i;
const serialized=/\.(asset|mat|anim|controller|overridecontroller|shadervariants|physicmaterial|physicsmaterial2d)$/i;
const text=/\.(uxml|uss|tss|json|csv|txt|xml|yaml|yml|inputactions|shadergraph|shadersubgraph)$/i;
const artwork=/\.(png|jpg|jpeg|tga|psd|bmp|exr|tif|tiff|fbx|obj|wav|ogg|mp3|aiff|flac)$/i;
const reserved=/(?:^|[\\/])(?:StreamingAssets|Plugins|Gizmos|Editor Default Resources|Fonts?)(?:[\\/]|$)/i;

export const ordinarySource=file=>source.test(file);
export function importKind(relative){
  if(reserved.test(relative))return;
  if(serialized.test(relative))return 'yaml';
  if(text.test(relative))return 'text';
  if(artwork.test(relative))return 'art';
}

// The Unity GUID and importer are inputs, never extra patch targets.
// readSource already verified each parent of this adjacent file.
export function importMetadata(file,budget){
  const meta=file+'.meta',stat=fs.lstatSync(meta,{throwIfNoEntry:false});
  if(!stat?.isFile()||stat.isSymbolicLink()||stat.nlink!==1||stat.size>256*1024||
     fs.realpathSync.native(meta)!==meta)throw Error('Expected an existing single-link .meta for '+file);
  if(budget&&(budget.metadata-=stat.size)<0)throw Error('Import metadata exceeds 16 MiB.');
  const bytes=fs.readFileSync(meta);
  if(bytes.length!==stat.size||!/^fileFormatVersion: 2\r?\nguid: (?!0{32})[a-f0-9]{32}\r?$/m.test(bytes.toString('utf8')))
    throw Error('Missing or invalid Unity import GUID for '+file);
  return createHash('sha256').update(bytes).digest('hex');
}

// Reject binary or engine-owned serialized objects even with a generic
// .asset extension. A context replacement may edit data, never retarget
// the serialized object, its local id or its backing script.
export function serializedIdentity(relative,value){
  if(!serialized.test(relative))return;
  if(!/^\uFEFF?%YAML 1\.1\r?\n%TAG !u! tag:unity3d\.com,2011:\r?\n--- !u!\d+ &-?\d+\r?\n/.test(value)||
     /\.asset$/i.test(relative)&&!/^--- !u!114 &-?\d+\r?\nMonoBehaviour:\r?$/m.test(value)||
     /^(?:  (?:m_(?:AtlasTextures?|GlyphTable|CharacterTable|FontInfo|FontFaceInfo|FontAssetType)|atlasTextures):|--- !u!(?:28|128) )/m.test(value))
    throw Error('Use an exclusive edit for binary, font or engine-owned assets: '+relative);
  const identity=createHash('sha256');
  for(const [line] of value.matchAll(/^(?:--- !u!|  m_Script:|  m_EditorClassIdentifier:).*$/gm))identity.update(line+'\n');
  return identity.digest('hex');
}
