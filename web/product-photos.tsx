import { ChangeEvent, useEffect, useRef, useState } from 'react';
import { Trash2, Upload } from 'lucide-react';
import type { StoredFile } from './product-files';
import { maxImageBytes } from './product-image';
import { api, Loading, message, notify, useData } from './ui';

export const maxPhotos = 20;
/** Address of a saved photo. Only photos are served inline; a print file is always downloaded. */
export const photoUrl = (productId: string, fileId: string) => '/api/catalog/products/' + productId + '/files/' + fileId + '/photo';
/** Photos chosen in the product form. They go up with the product save, as the main image does. */
export type PendingPhotos = { photos: File[]; change: (photos: File[]) => void; changed: () => Promise<void> };

/** Previews of the chosen files, freed when the choice changes. */
function usePreviews(files: File[]) {
  const [urls, setUrls] = useState<string[]>([]);
  useEffect(() => {
    const next = files.map(file => URL.createObjectURL(file));
    setUrls(next);
    return () => next.forEach(url => URL.revokeObjectURL(url));
  }, [files]);
  return urls;
}

/** Extra photos of a product. Without `edit`, the person only sees them. Removing a saved photo is immediate. */
export function ProductPhotos({ productId, name, edit }: { productId?: string; name: string; edit?: PendingPhotos }) {
  const path = productId ? 'catalog/products/' + productId + '/files' : null;
  const { data, error, loading, reload } = useData<StoredFile[]>(path);
  const saved = (data ?? []).filter(file => file.kind === 'PHOTO');
  const pending = edit?.photos ?? [];
  const previews = usePreviews(pending);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState('');
  const [confirming, setConfirming] = useState<string>();
  const input = useRef<HTMLInputElement>(null);

  function pick(event: ChangeEvent<HTMLInputElement>) {
    const chosen = [...(event.target.files ?? [])];
    event.target.value = '';
    if (!edit || !chosen.length) return;
    if (chosen.some(file => file.size > maxImageBytes)) { setFailure('Cada foto pode ter até 5 MB.'); return; }
    if (pending.length + chosen.length > maxPhotos) { setFailure('Envie até ' + maxPhotos + ' fotos por vez.'); return; }
    setFailure('');
    edit.change([...pending, ...chosen]);
  }

  async function remove(file: StoredFile) {
    setBusy(true);
    setFailure('');
    try {
      await api(path + '/' + file.id, undefined, 'DELETE');
      notify('Foto excluída.');
      await Promise.all([reload(), edit?.changed()]);
    } catch (err) {
      setFailure((err as Error).message);
    } finally {
      setBusy(false);
      setConfirming(undefined);
    }
  }

  if (!edit && path && data && !saved.length) return null;
  return <section className="preview-box" aria-busy={busy}>
    <div className="section-head">
      <h3>Fotos</h3>
      {edit && <>
        <input ref={input} type="file" hidden multiple accept="image/jpeg,image/png,image/webp" aria-label="Escolher fotos do produto" onChange={pick} />
        <button type="button" className="btn secondary small" disabled={busy} onClick={() => input.current?.click()}>
          <Upload size={14} aria-hidden="true" />Adicionar fotos</button>
      </>}
    </div>
    {edit && <p className="hint">Outros ângulos e detalhes, além da imagem principal. JPG, PNG ou WebP, até 5 MB cada. As novas fotos são enviadas ao salvar o produto.</p>}
    {message(failure || error)}
    {path && !data ? loading && <Loading label="Carregando fotos…" />
      : !saved.length && !pending.length ? <p className="muted">Nenhuma foto.</p>
      : <ul className="photo-grid" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(120px, 1fr))', gap: 8, margin: 0, padding: 0, listStyle: 'none' }}>
        {saved.map(file => <li key={file.id} className="stack" style={{ gap: 4 }}>
          <a href={photoUrl(productId!, file.id)} target="_blank" rel="noopener">
            <img className="product-image-preview" style={{ width: '100%', aspectRatio: '1', objectFit: 'cover' }} src={photoUrl(productId!, file.id)}
              alt={'Foto de ' + name + ': ' + file.originalName} loading="lazy" /></a>
          {edit && (confirming === file.id ? <div className="actions">
            <button type="button" className="btn danger small" disabled={busy} onClick={() => void remove(file)}>Confirmar</button>
            <button type="button" className="btn ghost small" disabled={busy} onClick={() => setConfirming(undefined)}>Cancelar</button>
          </div> : <button type="button" className="btn ghost small" disabled={busy} aria-label={'Excluir foto ' + file.originalName}
            onClick={() => setConfirming(file.id)}><Trash2 size={14} aria-hidden="true" />Excluir</button>)}
        </li>)}
        {pending.map((file, index) => <li key={'pending' + index} className="stack" style={{ gap: 4 }}>
          {previews[index] && <img className="product-image-preview" style={{ width: '100%', aspectRatio: '1', objectFit: 'cover' }} src={previews[index]}
            alt={'Nova foto: ' + file.name} />}
          <span className="hint">Enviada ao salvar</span>
          <button type="button" className="btn ghost small" aria-label={'Remover ' + file.name}
            onClick={() => edit?.change(pending.filter((_, item) => item !== index))}><Trash2 size={14} aria-hidden="true" />Remover</button>
        </li>)}
      </ul>}
  </section>;
}
