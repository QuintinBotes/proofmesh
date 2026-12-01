import axios from 'axios'
import axiosRetry from 'axios-retry'

axiosRetry(axios, { retries: 3 })

export const load = (id: string) => axios.get(`/orders/${id}`)
