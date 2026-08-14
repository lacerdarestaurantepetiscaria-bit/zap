import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, type ProductRow } from '../lib/api';
import { formatCents } from '../../shared/domain';
import { Badge, ErrorBox, Modal } from './ui';

interface OptionDraft {
  name: string;
  price: string;
}

/**
 * Editor visual de grupos de opções.
 *
 * Um grupo obrigatório (tamanho, proteína) vira variante de escolha única; um
 * grupo opcional vira adicional de múltipla escolha. O preço final é sempre
 * recalculado no servidor — aqui só se define a estrutura.
 */
export function OptionGroupModal({
  product,
  onClose,
}: {
  product: ProductRow;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const [groupName, setGroupName] = useState('');
  const [kind, setKind] = useState<'VARIANT' | 'ADDON'>('VARIANT');
  const [maxSelect, setMaxSelect] = useState(0);
  const [options, setOptions] = useState<OptionDraft[]>([{ name: '', price: '0' }]);

  const groupKey = groupName
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');

  const save = useMutation({
    mutationFn: () =>
      api.post(`/api/catalog/products/${product.id}/options`, {
        groupKey,
        groupName,
        kind,
        isRequired: kind === 'VARIANT',
        maxSelect: kind === 'ADDON' ? maxSelect : 1,
        options: options.filter((o) => o.name.trim()).map((o) => ({ name: o.name.trim(), price: o.price })),
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['products'] });
      onClose();
    },
  });

  const valid = groupKey.length >= 2 && options.filter((o) => o.name.trim()).length >= 1;

  return (
    <Modal
      title={`Opções de ${product.name}`}
      onClose={onClose}
      wide
      footer={
        <>
          <button className="btn" onClick={onClose}>
            Cancelar
          </button>
          <button className="btn btn-primary" disabled={save.isPending || !valid} onClick={() => save.mutate()}>
            Salvar grupo
          </button>
        </>
      }
    >
      {save.error && <ErrorBox error={save.error} />}

      <div className="grid grid-2">
        <div className="field">
          <label htmlFor="productoptions-f1">Nome do grupo *</label>
          <input id="productoptions-f1"
            className="input"
            value={groupName}
            onChange={(e) => setGroupName(e.target.value)}
            placeholder="Tamanho, Proteína, Adicionais…"
          />
        </div>
        <div className="field">
          <label htmlFor="productoptions-f2">Tipo *</label>
          <select id="productoptions-f2" className="select" value={kind} onChange={(e) => setKind(e.target.value as 'VARIANT' | 'ADDON')}>
            <option value="VARIANT">Escolha obrigatória (uma opção)</option>
            <option value="ADDON">Adicional opcional (várias opções)</option>
          </select>
        </div>
      </div>

      {kind === 'ADDON' && (
        <div className="field">
          <label htmlFor="productoptions-f3">Máximo de escolhas (0 = sem limite)</label>
          <input id="productoptions-f3"
            className="input"
            type="number"
            min={0}
            max={20}
            style={{ width: 140 }}
            value={maxSelect}
            onChange={(e) => setMaxSelect(Math.max(0, Number(e.target.value)))}
          />
        </div>
      )}

      <div className="field">
        <label>Opções *</label>
        <div className="stack">
          {options.map((option, index) => (
            <div key={index} className="row">
              <input
                className="input"
                placeholder="Nome (ex.: G, Carne Assada, Ovo)"
                value={option.name}
                onChange={(e) => {
                  const next = [...options];
                  next[index] = { ...option, name: e.target.value };
                  setOptions(next);
                }}
              />
              <input
                className="input"
                style={{ width: 150 }}
                placeholder="Preço adicional"
                value={option.price}
                onChange={(e) => {
                  const next = [...options];
                  next[index] = { ...option, price: e.target.value };
                  setOptions(next);
                }}
              />
              <button className="btn btn-sm" onClick={() => setOptions(options.filter((_, i) => i !== index))}>
                ✕
              </button>
            </div>
          ))}
          <button className="btn btn-sm" onClick={() => setOptions([...options, { name: '', price: '0' }])}>
            + Adicionar opção
          </button>
        </div>
      </div>

      <div className="alert alert-info" style={{ marginBottom: 0 }}>
        {kind === 'VARIANT'
          ? 'Obrigatório: o pedido é recusado pelo servidor se o cliente não escolher uma opção deste grupo.'
          : 'Opcional: o cliente pode escolher nenhum, um ou vários.'}
      </div>
    </Modal>
  );
}

/** Montagem visual de um combo a partir de produtos existentes. */
export function ComboModal({ product, onClose }: { product: ProductRow; onClose: () => void }) {
  const queryClient = useQueryClient();
  const products = useQuery({ queryKey: ['products'], queryFn: () => api.get<ProductRow[]>('/api/catalog/products') });
  const [items, setItems] = useState<{ productId: string; quantity: number }[]>(
    product.comboItems?.map((c) => ({ productId: c.productId, quantity: c.quantity })) ?? [],
  );

  const candidates = (products.data ?? []).filter((p) => p.id !== product.id && p.kind !== 'COMBO');
  const byId = new Map(candidates.map((p) => [p.id, p]));
  const componentsTotal = items.reduce((acc, i) => acc + (byId.get(i.productId)?.priceCents ?? 0) * i.quantity, 0);

  const save = useMutation({
    mutationFn: () =>
      api.put(`/api/catalog/products/${product.id}/combo`, {
        items: items.filter((i) => i.productId),
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['products'] });
      onClose();
    },
  });

  return (
    <Modal
      title={`Montar combo: ${product.name}`}
      onClose={onClose}
      wide
      footer={
        <>
          <button className="btn" onClick={onClose}>
            Cancelar
          </button>
          <button
            className="btn btn-primary"
            disabled={save.isPending || !items.some((i) => i.productId)}
            onClick={() => save.mutate()}
          >
            Salvar combo
          </button>
        </>
      }
    >
      {save.error && <ErrorBox error={save.error} />}

      <div className="field">
        <label>Itens que compõem o combo *</label>
        <div className="stack">
          {items.map((item, index) => (
            <div key={index} className="row">
              <select
                className="select"
                value={item.productId}
                onChange={(e) => {
                  const next = [...items];
                  next[index] = { ...item, productId: e.target.value };
                  setItems(next);
                }}
              >
                <option value="">Selecione…</option>
                {candidates.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} — {formatCents(p.priceCents)}
                  </option>
                ))}
              </select>
              <input
                className="input"
                type="number"
                min={1}
                style={{ width: 80 }}
                value={item.quantity}
                onChange={(e) => {
                  const next = [...items];
                  next[index] = { ...item, quantity: Math.max(1, Number(e.target.value)) };
                  setItems(next);
                }}
              />
              <button className="btn btn-sm" onClick={() => setItems(items.filter((_, i) => i !== index))}>
                ✕
              </button>
            </div>
          ))}
          <button className="btn btn-sm" onClick={() => setItems([...items, { productId: '', quantity: 1 }])}>
            + Adicionar item
          </button>
        </div>
      </div>

      <div className="row-between" style={{ padding: '10px 0' }}>
        <span className="muted small">Soma dos componentes</span>
        <span>{formatCents(componentsTotal)}</span>
      </div>
      <div className="row-between">
        <span className="muted small">Preço do combo</span>
        <span style={{ fontWeight: 700 }}>{formatCents(product.priceCents)}</span>
      </div>
      {componentsTotal > 0 && product.priceCents < componentsTotal && (
        <div className="row-between" style={{ color: 'var(--success)' }}>
          <span className="small">Economia para o cliente</span>
          <span>{formatCents(componentsTotal - product.priceCents)}</span>
        </div>
      )}

      <div className="alert alert-info mt-3" style={{ marginBottom: 0 }}>
        O combo é cobrado pelo próprio preço, não pela soma dos itens. Um combo não pode conter
        outro combo, e fica indisponível automaticamente se algum componente sair do cardápio.
      </div>
    </Modal>
  );
}

/** Resumo das opções configuradas, exibido na linha do produto. */
export function OptionSummary({ product }: { product: ProductRow }) {
  const groups = new Map<string, { name: string; required: boolean; count: number }>();
  for (const m of product.modifiers) {
    const existing = groups.get(m.groupKey);
    groups.set(m.groupKey, {
      name: m.groupName,
      required: existing?.required || m.isRequired,
      count: (existing?.count ?? 0) + 1,
    });
  }

  if (!groups.size && !product.comboItems?.length) return null;

  return (
    <div className="row wrap" style={{ gap: 4, marginTop: 4 }}>
      {product.comboItems?.length ? (
        <Badge tone="brand">combo: {product.comboItems.map((c) => `${c.quantity}x ${c.name}`).join(' + ')}</Badge>
      ) : null}
      {[...groups.values()].map((g) => (
        <Badge key={g.name} tone={g.required ? 'warning' : undefined}>
          {g.name}: {g.count} {g.required ? '(obrigatório)' : ''}
        </Badge>
      ))}
    </div>
  );
}
