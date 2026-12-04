import { defineDoctorConfig } from 'vite-doctor/config'
import vitehub from 'vite-hub/doctor'

export default defineDoctorConfig({
  extends: ['strict', 'vitehub/recommended'],
  extensions: [vitehub],
})
