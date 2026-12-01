import axios from 'axios'

export const load = (id: string) => axios.get(`/orders/${id}`, { timeout: 5000 })
