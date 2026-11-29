import { defineDoctorConfig } from 'vite-doctor/config'
import vitehub from 'vite-hub/doctor'

export default defineDoctorConfig({
  extends: ['typescript/strict', 'vite/strict', 'nitro/strict', 'vitehub/recommended'],
  extensions: [vitehub],
})
