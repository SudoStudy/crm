import { defineStore } from 'pinia'
import { getCurrentInstance } from 'vue'

export const globalStore = defineStore('crm-global', () => {
  const app = getCurrentInstance()
  const { $dialog, $socket } = app.appContext.config.globalProperties

  let callMethod = () => {}

  function setMakeCall(value) {
    callMethod = value
  }

  // reference: the { doctype, name } being called from, so the call is logged on it
  // even when the number isn't saved on that record.
  function makeCall(number, reference = null) {
    callMethod(number, reference)
  }

  return {
    $dialog,
    $socket,
    makeCall,
    setMakeCall,
  }
})
