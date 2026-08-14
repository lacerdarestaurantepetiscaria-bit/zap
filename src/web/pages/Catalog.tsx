import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, type ProductRow } from '../lib/api';
import { PRODUCTION_SECTORS, SECTOR_LABEL, formatCents, type ProductionSector } from '../../shared/domain';
import { useAuth } from '../lib/auth';
import { Badge, Card, Empty, ErrorBox, Loading, Modal, PageHead } from '../components/ui';
import { ComboModal, OptionGroupModal, OptionSummary } from '../components/ProductOptions';

export default function CatalogPage() {
  const { can } = useAuth();
  const queryClient = useQueryClient();
  const [createOpen, setCreateOpen] = useState(false);
  const [optionsFor, setOptionsFor] = useState<ProductRow | null>(null);
  const [comboFor, setComboFor] = useState<ProductRow | null>(null);

  const products = useQuery({ queryKey: ['products'], queryFn: () => api.get<ProductRow[]>('/api/catalog/products') });

  const toggle = useMutation({
    mutationFn: ({ id, available }: { id: string; available: boolean }) =>
      api.patch(`/api/catalog/products/${id}`, { available }),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['products'] }),
  });

  const grouped = (products.data ?? []).reduce<Record<string, ProductRow[]>>((acc, p) => {
    const key = p.categoryName ?? 'Sem categoria';
    (acc[key] ??= []).push(p);
    return acc;
  }, {});

  return (
    <>
      <PageHead
        title="Cardápio"
        subtitle="A IA só pode oferecer itens marcados como disponíveis."
        actions={
          can('catalog:write') ? (
            <button className="btn btn-primary" onClick={() => setCreateOpen(true)}>
              Novo produto
            </button>
          ) : null
        }
      />

      {toggle.error && <ErrorBox error={toggle.error} />}

      {products.isLoading ? (
        <Loading />
      ) : products.error ? (
        <ErrorBox error={products.error} />
      ) : Object.keys(grouped).length === 0 ? (
        <Card>
          <Empty icon="🍽️" title="Cardápio vazio" hint="Cadastre produtos para a IA poder vender." />
        </Card>
      ) : (
        Object.entries(grouped).map(([category, items]) => (
          <Card key={category} className="mt-3">
            <div className="card-head">
              <h3>{category}</h3>
              <span className="small muted">{items.length} itens</span>
            </div>
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Produto</th>
                    <th>Setor</th>
                    <th className="num">Preço</th>
                    <th>Disponível</th>
                    {can('catalog:write') && <th></th>}
                  </tr>
                </thead>
                <tbody>
                  {items.map((p) => (
                    <tr key={p.id}>
                      <td>
                        <strong>{p.name}</strong>
                        {p.description && <div className="small muted">{p.description}</div>}
                        <OptionSummary product={p} />
                      </td>
                      <td className="small">
                        {SECTOR_LABEL[p.productionSector as ProductionSector] ?? p.productionSector}
                      </td>
                      <td className="num">{formatCents(p.priceCents)}</td>
                      <td>
                        <Badge tone={p.available && p.active ? 'success' : 'danger'}>
                          {p.available && p.active ? 'Disponível' : 'Indisponível'}
                        </Badge>
                      </td>
                      {can('catalog:write') && (
                        <td>
                          <div className="row" style={{ gap: 4 }}>
                            <button
                              className="btn btn-sm"
                              disabled={toggle.isPending}
                              onClick={() => toggle.mutate({ id: p.id, available: !p.available })}
                            >
                              {p.available ? 'Desativar' : 'Ativar'}
                            </button>
                            <button className="btn btn-sm" onClick={() => setOptionsFor(p)}>
                              Opções
                            </button>
                            <button className="btn btn-sm" onClick={() => setComboFor(p)}>
                              Combo
                            </button>
                          </div>
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>
        ))
      )}

      {createOpen && <CreateProductModal onClose={() => setCreateOpen(false)} />}
      {optionsFor && <OptionGroupModal product={optionsFor} onClose={() => setOptionsFor(null)} />}
      {comboFor && <ComboModal product={comboFor} onClose={() => setComboFor(null)} />}
    </>
  );
}

function CreateProductModal({ onClose }: { onClose: () => void }) {
  const queryClient = useQueryClient();
  const [form, setForm] = useState({ name: '', price: '', description: '', productionSector: 'KITCHEN' as ProductionSector });

  const categories = useQuery({
    queryKey: ['categories'],
    queryFn: () => api.get<{ id: string; name: string }[]>('/api/catalog/categories'),
  });
  const [categoryId, setCategoryId] = useState('');

  const create = useMutation({
    mutationFn: () =>
      api.post('/api/catalog/products', {
        name: form.name,
        price: form.price,
        description: form.description || undefined,
        productionSector: form.productionSector,
        categoryId: categoryId || null,
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['products'] });
      onClose();
    },
  });

  return (
    <Modal
      title="Novo produto"
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>
            Cancelar
          </button>
          <button className="btn btn-primary" disabled={create.isPending || form.name.length < 2} onClick={() => create.mutate()}>
            Salvar
          </button>
        </>
      }
    >
      {create.error && <ErrorBox error={create.error} />}
      <div className="field">
        <label htmlFor="catalog-f1">Nome *</label>
        <input id="catalog-f1" className="input" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
      </div>
      <div className="field">
        <label htmlFor="catalog-f2">Preço (R$) *</label>
        <input id="catalog-f2" className="input" value={form.price} onChange={(e) => setForm({ ...form, price: e.target.value })} placeholder="39,00" />
      </div>
      <div className="field">
        <label htmlFor="catalog-f3">Categoria</label>
        <select id="catalog-f3" className="select" value={categoryId} onChange={(e) => setCategoryId(e.target.value)}>
          <option value="">Sem categoria</option>
          {(categories.data ?? []).map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </select>
      </div>
      <div className="field">
        <label htmlFor="catalog-f4">Setor de produção</label>
        <select id="catalog-f4"
          className="select"
          value={form.productionSector}
          onChange={(e) => setForm({ ...form, productionSector: e.target.value as ProductionSector })}
        >
          {PRODUCTION_SECTORS.map((s) => (
            <option key={s} value={s}>
              {SECTOR_LABEL[s]}
            </option>
          ))}
        </select>
      </div>
      <div className="field">
        <label htmlFor="catalog-f5">Descrição</label>
        <textarea id="catalog-f5" className="textarea" value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} />
      </div>
    </Modal>
  );
}
